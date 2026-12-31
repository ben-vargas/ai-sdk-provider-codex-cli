import { describe, it, expect, vi, beforeEach } from 'vitest';
import { streamText } from 'ai';
import { ExecLanguageModel } from '../exec-language-model.js';
import { createCodexExec } from '../exec-provider.js';
import type { CodexExecSettings } from '../types.js';
import type { LanguageModelV4CallOptions, SharedV4Warning } from '@ai-sdk/provider';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Helper to create a mock spawn that emits JSONL events
function makeMockSpawn(lines: string[], exitCode = 0) {
  return vi.fn((_cmd: string, args: string[]) => {
    const child = new EventEmitter() as any;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = vi.fn();

    // Capture stdin data for testing
    let stdinData = '';
    child.stdin.on('data', (chunk: Buffer) => {
      stdinData += chunk.toString();
    });

    // If our code passes --output-last-message <path>, write there too
    const idx = args.indexOf('--output-last-message');
    if (idx !== -1 && args[idx + 1]) {
      try {
        writeFileSync(args[idx + 1]!, 'Fallback last message\n');
      } catch {}
    }

    // emit lines asynchronously
    setTimeout(() => {
      for (const l of lines) child.stdout.write(l + '\n');
      child.stdout.end();
      child.emit('close', exitCode);
    }, 5);

    // Store stdinData on child for test access
    child._stdinData = () => stdinData;

    return child;
  });
}

// Mock child_process
vi.mock('node:child_process', async () => {
  let currentMock: (cmd: string, args: string[], opts?: object) => any = makeMockSpawn(
    [],
    0,
  ) as any;
  const mod = {
    spawn: (cmd: string, args: string[], opts?: object) => currentMock(cmd, args, opts),
    __setSpawnMock: (fn: any) => {
      currentMock = fn;
    },
  } as any;
  return mod;
});

// Access the helper to swap mocks inside tests
const childProc = await import('node:child_process');
// The vi.mock factory above augments the module with __setSpawnMock, which the
// node:child_process module type cannot express.
const mockableChildProc = childProc as unknown as {
  __setSpawnMock: (fn: (cmd: string, args: string[]) => unknown) => void;
};

describe('ExecLanguageModel', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('doGenerate returns text and sessionId from experimental JSON events', async () => {
    const lines = [
      JSON.stringify({
        type: 'thread.started',
        thread_id: 'thread-123',
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'Hello JSON' },
      }),
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const res = await model.doGenerate({ prompt: [{ role: 'user', content: 'Say hi' }] as any });
    expect(res.content[0]).toMatchObject({ type: 'text', text: 'Hello JSON' });
    expect(res.providerMetadata?.['codex-cli']).toMatchObject({ sessionId: 'thread-123' });
    expect(res.usage).toMatchObject({
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: undefined },
      outputTokens: { total: 5, text: undefined, reasoning: undefined },
    });
    expect(res.usage.raw).toBeDefined();
    expect(res.finishReason).toEqual({ unified: 'stop', raw: undefined });
  });

  it('sums usage over the turns of an active goal and returns the last answer', async () => {
    // Emitted by `codex exec --experimental-json` 0.180.0 for a goal that takes two
    // turns (thread id anonymized): since 0.178 the run continues until the goal ends
    // and reports usage per turn.
    const lines = [
      '{"type":"thread.started","thread_id":"01990000-0000-7000-8000-000000000020"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"tool_call","tool":"goalscreate_goal"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Turn one done."}}',
      '{"type":"turn.completed","usage":{"input_tokens":300,"cached_input_tokens":100,"cache_write_input_tokens":20,"output_tokens":30,"reasoning_output_tokens":4}}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_2","type":"tool_call","tool":"goalsupdate_goal"}}',
      '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"Goal finished."}}',
      '{"type":"turn.completed","usage":{"input_tokens":3000,"cached_input_tokens":2000,"cache_write_input_tokens":0,"output_tokens":300,"reasoning_output_tokens":40}}',
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const res = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Finish the goal' }] as any,
    });

    expect(res.content).toEqual([{ type: 'text', text: 'Goal finished.' }]);
    expect(res.usage).toMatchObject({
      inputTokens: { total: 3300, noCache: 1180, cacheRead: 2100, cacheWrite: 20 },
      outputTokens: { total: 330, reasoning: 44 },
    });
    expect(res.usage.raw).toEqual({
      input_tokens: 3300,
      cached_input_tokens: 2100,
      cache_write_input_tokens: 20,
      output_tokens: 330,
      reasoning_output_tokens: 44,
    });
  });

  it('parses the codex 0.153.4 exec JSONL stream (gpt-6-astra) with the extended usage fields', async () => {
    // Captured from `codex exec --experimental-json -m gpt-6-astra` on 0.153.4 (thread id anonymized).
    const lines = [
      '{"type":"thread.started","thread_id":"01990000-0000-7000-8000-000000000010"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"pong"}}',
      '{"type":"turn.completed","usage":{"input_tokens":16537,"cached_input_tokens":12288,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}',
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-6-astra',
      settings: { allowNpx: true, color: 'never' },
    });
    const res = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Reply with exactly the word: pong' }] as any,
    });

    expect(res.content[0]).toMatchObject({ type: 'text', text: 'pong' });
    expect(res.providerMetadata?.['codex-cli']).toMatchObject({
      sessionId: '01990000-0000-7000-8000-000000000010',
    });
    expect(res.usage).toMatchObject({
      inputTokens: { total: 16537, noCache: 4249, cacheRead: 12288, cacheWrite: 0 },
      outputTokens: { total: 5, reasoning: 0 },
    });
    expect(res.usage.raw).toMatchObject({
      cache_write_input_tokens: 0,
      reasoning_output_tokens: 0,
    });
    expect(res.finishReason).toEqual({ unified: 'stop', raw: undefined });
  });

  it('maps a non-zero cache_write_input_tokens out of noCache', async () => {
    const lines = [
      '{"type":"thread.started","thread_id":"thread-cache-write"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"ok"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":600,"cache_write_input_tokens":300,"output_tokens":5,"reasoning_output_tokens":2}}',
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-6-astra',
      settings: { allowNpx: true, color: 'never' },
    });
    const res = await model.doGenerate({
      prompt: [{ role: 'user', content: 'hi' }] as any,
    });

    expect(res.usage.inputTokens).toEqual({
      total: 1000,
      noCache: 100,
      cacheRead: 600,
      cacheWrite: 300,
    });
    expect(res.usage.outputTokens).toEqual({ total: 5, text: undefined, reasoning: 2 });
  });

  it('doGenerate includes tool-call and tool-result parts in content', async () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-tools-generate' }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item_0',
          item_type: 'command_execution',
          command: 'ls -la',
          aggregated_output: '',
          exit_code: null,
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_0',
          item_type: 'command_execution',
          command: 'ls -la',
          aggregated_output: 'README.md\n',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', item_type: 'assistant_message', text: 'done' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 4, output_tokens: 2, cached_input_tokens: 1 },
      }),
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const res = await model.doGenerate({
      prompt: [{ role: 'user', content: 'List files' }] as any,
    });

    expect(res.content.map((part) => part.type)).toEqual(['tool-call', 'tool-result', 'text']);
    expect(res.content[0]).toMatchObject({
      type: 'tool-call',
      toolName: 'exec',
      providerExecuted: true,
      dynamic: true,
    });
    expect(res.content[1]).toMatchObject({
      type: 'tool-result',
      toolName: 'exec',
      dynamic: true,
      result: {
        command: 'ls -la',
        aggregatedOutput: 'README.md\n',
        exitCode: 0,
        status: 'completed',
      },
    });
    expect(res.content[2]).toMatchObject({ type: 'text', text: 'done' });
  });

  it('doStream yields response-metadata, text-delta, finish', async () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'Streamed hello' },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }),
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'Say hi' }] as any,
    });

    const received: any[] = [];
    void ((stream as any).getReader ? undefined : null); // ensure Web stream compat
    const rs = stream as ReadableStream<any>;
    const it = (rs as any)[Symbol.asyncIterator]();
    for await (const part of it) received.push(part);

    const types = received.map((p) => p.type);
    expect(types).toContain('response-metadata');
    expect(types).toContain('text-delta');
    expect(types).toContain('finish');
    const deltaPayload = received.find((p) => p.type === 'text-delta');
    expect(deltaPayload?.delta).toBe('Streamed hello');
  });

  it('streams tool events for command execution items', async () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-tools' }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item_0',
          item_type: 'command_execution',
          command: 'ls -la',
          aggregated_output: '',
          exit_code: null,
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_0',
          item_type: 'command_execution',
          command: 'ls -la',
          aggregated_output: 'README.md\n',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', item_type: 'assistant_message', text: 'done' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 4, output_tokens: 2, cached_input_tokens: 1 },
      }),
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'List files' }] as any,
    });

    const received: any[] = [];
    const rs = stream as ReadableStream<any>;
    const iterator = (rs as any)[Symbol.asyncIterator]();
    for await (const part of iterator) received.push(part);

    const toolCall = received.find((p) => p.type === 'tool-call');
    expect(toolCall?.toolName).toBe('exec');
    expect(toolCall?.providerExecuted).toBe(true);
    expect(toolCall?.dynamic).toBe(true);
    expect(toolCall?.input).toContain('ls -la');

    const toolResult = received.find((p) => p.type === 'tool-result');
    expect(toolResult?.toolCallId).toBe(toolCall?.toolCallId);
    expect(toolResult?.dynamic).toBe(true);
    expect(toolResult?.result).toMatchObject({
      command: 'ls -la',
      aggregatedOutput: 'README.md\n',
      exitCode: 0,
      status: 'completed',
    });

    const finish = received.find((p) => p.type === 'finish');
    expect(finish?.usage).toMatchObject({
      inputTokens: { total: 4, noCache: 3, cacheRead: 1, cacheWrite: undefined },
      outputTokens: { total: 2, text: undefined, reasoning: undefined },
    });
    expect(finish?.usage.raw).toBeDefined();
    expect(finish?.finishReason).toEqual({ unified: 'stop', raw: undefined });
  });

  it('reassembles a JSONL event split across two stdout data chunks', async () => {
    const threadLine = JSON.stringify({ type: 'thread.started', thread_id: 'thread-split' }) + '\n';
    const itemLine =
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'Hello Split' },
      }) + '\n';
    const turnLine =
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) +
      '\n';
    // Split mid-JSON so neither fragment alone is valid JSON
    const splitAt = 40;
    const itemPart1 = itemLine.slice(0, splitAt);
    const itemPart2 = itemLine.slice(splitAt);

    (childProc as any).__setSpawnMock((_cmd: string, _args: string[]) => {
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = vi.fn();

      // Force distinct stdout 'data' events with macrotask gaps between partial writes
      setTimeout(() => {
        child.stdout.write(threadLine);
        setTimeout(() => {
          child.stdout.write(itemPart1);
          setTimeout(() => {
            child.stdout.write(itemPart2);
            setTimeout(() => {
              child.stdout.write(turnLine);
              child.stdout.end();
              child.emit('close', 0);
            }, 0);
          }, 0);
        }, 0);
      }, 5);

      return child;
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'Say hi' }] as any,
    });

    const received: any[] = [];
    const rs = stream as ReadableStream<any>;
    const it = (rs as any)[Symbol.asyncIterator]();
    for await (const part of it) received.push(part);

    const types = received.map((p) => p.type);
    expect(types).toContain('response-metadata');
    expect(types).toContain('text-delta');
    expect(types).toContain('finish');
    const deltaPayload = received.find((p) => p.type === 'text-delta');
    expect(deltaPayload?.delta).toBe('Hello Split');
    const finish = received.find((p) => p.type === 'finish');
    expect(finish?.usage).toMatchObject({
      inputTokens: { total: 1 },
      outputTokens: { total: 1 },
    });
  });

  it('flushes a final JSONL line delivered without a trailing newline before close', async () => {
    // The final item.completed event is split mid-JSON across two data chunks, and the
    // completing fragment has no trailing newline. Neither fragment alone is valid JSON,
    // and there is no later data event or newline to trigger processing — so the event
    // can only be parsed via the close-time stdoutBuffer flush path.
    const threadLine = JSON.stringify({ type: 'thread.started', thread_id: 'thread-noeol' }) + '\n';
    const itemLine = JSON.stringify({
      type: 'item.completed',
      item: { item_type: 'assistant_message', text: 'Flushed Split' },
    }); // intentionally no trailing \n
    // Split mid-JSON so neither fragment alone is valid JSON
    const splitAt = 40;
    const itemPart1 = itemLine.slice(0, splitAt);
    const itemPart2 = itemLine.slice(splitAt);

    (childProc as any).__setSpawnMock((_cmd: string, _args: string[]) => {
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = vi.fn();

      // Force distinct stdout 'data' events; final fragment has no \n and close follows immediately
      setTimeout(() => {
        child.stdout.write(threadLine);
        setTimeout(() => {
          child.stdout.write(itemPart1);
          setTimeout(() => {
            child.stdout.write(itemPart2);
            child.stdout.end();
            child.emit('close', 0);
          }, 0);
        }, 0);
      }, 5);

      return child;
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'Say hi' }] as any,
    });

    const received: any[] = [];
    const rs = stream as ReadableStream<any>;
    const it = (rs as any)[Symbol.asyncIterator]();
    for await (const part of it) received.push(part);

    const types = received.map((p) => p.type);
    expect(types).toContain('text-delta');
    expect(types).toContain('finish');
    const deltaPayload = received.find((p) => p.type === 'text-delta');
    expect(deltaPayload?.delta).toBe('Flushed Split');
  });

  it('marks provider-executed exec tools dynamic for AI SDK UI streams', async () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-tools-ui' }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item_ui_0',
          item_type: 'command_execution',
          command: 'ls -la',
          aggregated_output: '',
          exit_code: null,
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_ui_0',
          item_type: 'command_execution',
          command: 'ls -la',
          aggregated_output: 'README.md\n',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 4, output_tokens: 2, cached_input_tokens: 1 },
      }),
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const result = streamText({
      model: model as never,
      prompt: 'List files',
    });

    const parts: unknown[] = [];
    for await (const part of result.toUIMessageStream()) {
      parts.push(part);
    }

    expect(JSON.stringify(parts)).not.toContain('Model tried to call unavailable tool');
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-input-start',
        toolName: 'exec',
        providerExecuted: true,
        dynamic: true,
      }),
    );
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-input-available',
        toolName: 'exec',
        providerExecuted: true,
        dynamic: true,
      }),
    );
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-output-available',
        providerExecuted: true,
        dynamic: true,
      }),
    );
  });

  it('includes approval/sandbox flags and output-last-message; uses npx with allowNpx', async () => {
    let seen: any = { cmd: '', args: [] as string[] };
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-2' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      seen = { cmd, args };
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        allowNpx: true,
        color: 'never',
        approvalMode: 'on-request',
        sandboxMode: 'workspace-write',
        skipGitRepoCheck: true,
        outputLastMessageFile: join(mkdtempSync(join(tmpdir(), 'codex-test-')), 'last.txt'),
      },
    });

    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(['npx', 'node']).toContain(seen.cmd);
    expect(seen.args).toContain('exec');
    expect(seen.args).toContain('--experimental-json');
    expect(seen.args).not.toContain('--json');
    expect(seen.args).toContain('-c');
    expect(seen.args).toContain('approval_policy=on-request');
    expect(seen.args).toContain('sandbox_mode=workspace-write');
    expect(seen.args).toContain('--skip-git-repo-check');
    expect(seen.args).toContain('--output-last-message');
  });

  it('spawns an explicit executable codexPath directly (not via node)', async () => {
    let seen: any = { cmd: '', args: [] as string[] };
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-explicit-exe' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      seen = { cmd, args };
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        codexPath: '/opt/homebrew/bin/codex',
        color: 'never',
        skipGitRepoCheck: true,
      },
    });

    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(seen.cmd).toBe('/opt/homebrew/bin/codex');
    expect(seen.args[0]).toBe('exec');
    expect(seen.args).toContain('--experimental-json');
  });

  it('spawns an explicit JS codexPath via node', async () => {
    let seen: any = { cmd: '', args: [] as string[] };
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-explicit-js' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      seen = { cmd, args };
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        codexPath: '/fake/codex.js',
        color: 'never',
        skipGitRepoCheck: true,
      },
    });

    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(seen.cmd).toBe('node');
    expect(seen.args[0]).toBe('/fake/codex.js');
    expect(seen.args).toContain('exec');
    expect(seen.args).toContain('--experimental-json');
  });

  it('retains user-provided outputLastMessageFile when fallback is used', async () => {
    let outputPath = '';
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-last-user' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      const idx = args.indexOf('--output-last-message');
      outputPath = idx !== -1 ? (args[idx + 1] ?? '') : '';
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const dir = mkdtempSync(join(tmpdir(), 'codex-last-msg-user-'));
    const filePath = join(dir, 'last.txt');

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        allowNpx: true,
        color: 'never',
        outputLastMessageFile: filePath,
      },
    });

    const res = await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(res.content[0]).toMatchObject({ type: 'text', text: 'Fallback last message' });
    expect(outputPath).toBe(filePath);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toContain('Fallback last message');
  });

  it('cleans up auto-created outputLastMessageFile after fallback', async () => {
    let outputPath = '';
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-last-auto' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      const idx = args.indexOf('--output-last-message');
      outputPath = idx !== -1 ? (args[idx + 1] ?? '') : '';
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        allowNpx: true,
        color: 'never',
      },
    });

    const res = await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(res.content[0]).toMatchObject({ type: 'text', text: 'Fallback last message' });
    expect(outputPath).toBeTruthy();
    expect(existsSync(outputPath)).toBe(false);
  });

  describe('owned --output-last-message cleanup', () => {
    // A mock child whose lifecycle the test controls. Writes the fallback file
    // like the real CLI, then emits the requested outcome.
    function makeControlledSpawn(opts: {
      lines?: string[];
      outcome: 'close' | 'error' | 'hang';
      exitCode?: number;
      onSpawn?: (child: any, outputPath: string) => void;
    }) {
      return (_cmd: string, args: string[]) => {
        const child = new EventEmitter() as any;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        const idx = args.indexOf('--output-last-message');
        const outputPath = idx !== -1 ? (args[idx + 1] ?? '') : '';
        if (outputPath) writeFileSync(outputPath, 'Fallback last message\n');
        child.kill = vi.fn();
        opts.onSpawn?.(child, outputPath);
        setTimeout(() => {
          if (opts.outcome === 'hang') return;
          for (const l of opts.lines ?? []) child.stdout.write(l + '\n');
          child.stdout.end();
          if (opts.outcome === 'error') {
            // Node emits 'error' and then still emits 'close' for a failed spawn.
            child.emit('error', new Error('spawn failed'));
            child.emit('close', -2);
          } else {
            child.emit('close', opts.exitCode ?? 0);
          }
        }, 5);
        return child;
      };
    }

    function captureOutputPath(spawnImpl: (cmd: string, args: string[]) => unknown) {
      const captured = { path: '' };
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        const idx = args.indexOf('--output-last-message');
        captured.path = idx !== -1 ? (args[idx + 1] ?? '') : '';
        return spawnImpl(cmd, args);
      });
      return captured;
    }

    const agentMessage = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-owned' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_0', type: 'agent_message', text: 'stream reply' },
      }),
    ];

    it('removes the owned file and its temp dir after a streamed agent_message (no fallback read)', async () => {
      const captured = captureOutputPath(
        makeControlledSpawn({ lines: agentMessage, outcome: 'close' }),
      );
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: { allowNpx: true } });
      const res = await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(res.content[0]).toMatchObject({ type: 'text', text: 'stream reply' });
      expect(captured.path).toBeTruthy();
      expect(existsSync(captured.path)).toBe(false);
      expect(existsSync(dirname(captured.path))).toBe(false);
    });

    it('keeps a caller-supplied outputLastMessageFile after a streamed agent_message', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'codex-last-msg-user-'));
      const filePath = join(dir, 'last.txt');
      const captured = captureOutputPath(
        makeControlledSpawn({ lines: agentMessage, outcome: 'close' }),
      );
      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, outputLastMessageFile: filePath },
      });
      const res = await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(res.content[0]).toMatchObject({ type: 'text', text: 'stream reply' });
      expect(captured.path).toBe(filePath);
      expect(existsSync(filePath)).toBe(true);
    });

    it('removes the owned file on a nonzero exit', async () => {
      const captured = captureOutputPath(makeControlledSpawn({ outcome: 'close', exitCode: 2 }));
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: { allowNpx: true } });
      await expect(
        model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any }),
      ).rejects.toThrow(/exited with code 2/);
      expect(existsSync(captured.path)).toBe(false);
    });

    it('removes the owned file after turn.failed', async () => {
      const captured = captureOutputPath(
        makeControlledSpawn({
          lines: [JSON.stringify({ type: 'turn.failed', error: { message: 'boom' } })],
          outcome: 'close',
        }),
      );
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: { allowNpx: true } });
      await expect(
        model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any }),
      ).rejects.toThrow(/boom/);
      expect(existsSync(captured.path)).toBe(false);
    });

    it('rejects with an APICallError and removes the owned file on a child error', async () => {
      const captured = captureOutputPath(makeControlledSpawn({ outcome: 'error' }));
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: { allowNpx: true } });
      await expect(
        model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any }),
      ).rejects.toMatchObject({ name: 'AI_APICallError', message: 'spawn failed' });
      expect(existsSync(captured.path)).toBe(false);
    });

    it('removes the owned file when aborted after spawn', async () => {
      const captured = captureOutputPath(
        makeControlledSpawn({
          outcome: 'hang',
          onSpawn: (child) => {
            // A real SIGTERM ends the process; emulate that with a close event.
            child.kill = vi.fn(() => setTimeout(() => child.emit('close', null), 5));
          },
        }),
      );
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: { allowNpx: true } });
      const ac = new AbortController();
      const pending = model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        abortSignal: ac.signal,
      });
      setTimeout(() => ac.abort(new Error('aborted')), 10);
      await expect(pending).rejects.toThrow();
      expect(existsSync(captured.path)).toBe(false);
    });

    it('removes the owned file for a pre-aborted request even if the child writes it during termination', async () => {
      let closed: Promise<void> = Promise.resolve();
      const captured = captureOutputPath(
        makeControlledSpawn({
          outcome: 'hang',
          onSpawn: (child, outputPath) => {
            child.kill = vi.fn(() => {
              closed = new Promise<void>((resolve) => {
                setTimeout(() => {
                  // Late write from the dying process (recreate the dir so the
                  // write lands even if the immediate cleanup already ran), then
                  // the real close.
                  mkdirSync(dirname(outputPath), { recursive: true });
                  writeFileSync(outputPath, 'late write\n');
                  child.emit('close', null);
                  resolve();
                }, 10);
              });
            });
          },
        }),
      );
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: { allowNpx: true } });
      const ac = new AbortController();
      const reason = new Error('aborted');
      ac.abort(reason);
      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: 'Hi' }] as any,
          abortSignal: ac.signal,
        }),
      ).rejects.toBe(reason);
      await closed;
      expect(existsSync(captured.path)).toBe(false);
    });

    it('keeps a caller-supplied outputLastMessageFile through the pre-aborted sequence', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'codex-last-msg-user-'));
      const filePath = join(dir, 'last.txt');
      let closed: Promise<void> = Promise.resolve();
      captureOutputPath(
        makeControlledSpawn({
          outcome: 'hang',
          onSpawn: (child, outputPath) => {
            child.kill = vi.fn(() => {
              closed = new Promise<void>((resolve) => {
                setTimeout(() => {
                  mkdirSync(dirname(outputPath), { recursive: true });
                  writeFileSync(outputPath, 'late write\n');
                  child.emit('close', null);
                  resolve();
                }, 10);
              });
            });
          },
        }),
      );
      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, outputLastMessageFile: filePath },
      });
      const ac = new AbortController();
      ac.abort(new Error('aborted'));
      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: 'Hi' }] as any,
          abortSignal: ac.signal,
        }),
      ).rejects.toThrow();
      await closed;
      expect(existsSync(filePath)).toBe(true);
      expect(readFileSync(filePath, 'utf8')).toContain('late write');
    });
  });

  it('sets isError for failed command execution', async () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-fail' }),
      JSON.stringify({
        type: 'item.started',
        item: {
          id: 'item_fail',
          item_type: 'command_execution',
          command: 'false',
          aggregated_output: '',
          exit_code: null,
          status: 'in_progress',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_fail',
          item_type: 'command_execution',
          command: 'false',
          aggregated_output: '',
          exit_code: 1,
          status: 'failed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', item_type: 'assistant_message', text: 'oops' },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }),
    ];
    (childProc as any).__setSpawnMock(makeMockSpawn(lines, 0));

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'fail please' }] as any,
    });

    const received: any[] = [];
    const rs = stream as ReadableStream<any>;
    for await (const part of (rs as any)[Symbol.asyncIterator]()) received.push(part);

    const toolResult = received.find((p) => p.type === 'tool-result');
    expect(toolResult?.isError).toBe(true);
    expect(toolResult?.toolName).toBe('exec');
    expect(toolResult?.result).toMatchObject({
      command: 'false',
      exitCode: 1,
      status: 'failed',
    });
  });

  it('maps deprecated fullAuto to -c sandbox_mode=workspace-write + approval_policy=never and never emits --full-auto', async () => {
    let lastArgs: string[] = [];
    const lines = [
      JSON.stringify({
        id: '1',
        msg: {
          type: 'session_configured',
          session_id: 'sess-3',
          model: 'gpt-5',
          history_log_id: 0,
          history_entry_count: 0,
        },
      }),
      JSON.stringify({ id: '2', msg: { type: 'task_complete', last_agent_message: 'OK' } }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, fullAuto: true, color: 'never' },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    // Codex CLI 0.147 removed `codex exec --full-auto`. The flag used to pin
    // approval_policy=never (even with approvals_reviewer=auto_review) and the
    // workspace-write sandbox, so both are emitted through -c overrides.
    expect(lastArgs).not.toContain('--full-auto');
    expect(lastArgs).toContain('sandbox_mode=workspace-write');
    expect(lastArgs).toContain('approval_policy=never');
    expect(lastArgs).not.toContain('approval_policy=on-request');
  });

  it.each(['user', 'auto_review'])(
    'keeps approval_policy=never for fullAuto regardless of approvals_reviewer=%s',
    async (reviewer) => {
      let lastArgs: string[] = [];
      const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-fa' })];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        lastArgs = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          fullAuto: true,
          configOverrides: { approvals_reviewer: reviewer },
        },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(lastArgs).toContain('approval_policy=never');
      expect(lastArgs).toContain(`approvals_reviewer=${reviewer}`);
    },
  );

  it('lets an explicit approvalMode win over the fullAuto never default', async () => {
    let lastArgs: string[] = [];
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-fa-explicit' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never', fullAuto: true, approvalMode: 'on-request' },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(lastArgs).toContain('approval_policy=on-request');
    expect(lastArgs).not.toContain('approval_policy=never');
  });

  it('translates the deprecated on-failure alias to on-request even with fullAuto', async () => {
    let lastArgs: string[] = [];
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-fa-alias' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never', fullAuto: true, approvalMode: 'on-failure' },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(lastArgs).toContain('approval_policy=on-request');
    expect(lastArgs.join(' ')).not.toContain('approval_policy=on-failure');
    expect(lastArgs).not.toContain('approval_policy=never');
  });

  it('treats a provider defaultSettings.approvalMode as explicit when fullAuto is set per model', async () => {
    let lastArgs: string[] = [];
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-fa-default' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const provider = createCodexExec({
      defaultSettings: { allowNpx: true, color: 'never', approvalMode: 'untrusted' },
    });
    const model = provider('gpt-5', { fullAuto: true });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(lastArgs).toContain('approval_policy=untrusted');
    expect(lastArgs).not.toContain('approval_policy=never');
  });

  it('emits configOverrides.approval_policy after the fullAuto default so it can replace it', async () => {
    let lastArgs: string[] = [];
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-fa-override' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        allowNpx: true,
        color: 'never',
        fullAuto: true,
        configOverrides: { approval_policy: 'on-request' },
      },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    const neverIdx = lastArgs.indexOf('approval_policy=never');
    const overrideIdx = lastArgs.indexOf('approval_policy=on-request');
    expect(neverIdx).toBeGreaterThan(-1);
    expect(overrideIdx).toBeGreaterThan(neverIdx);
  });

  it('emits configOverrides.service_tier after the serviceTier setting so it can replace it', async () => {
    let lastArgs: string[] = [];
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-tier-override' })];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-6-sol',
      settings: {
        allowNpx: true,
        color: 'never',
        serviceTier: 'fast',
        configOverrides: { service_tier: 'default' },
      },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    const settingIdx = lastArgs.indexOf('service_tier="fast"');
    const overrideIdx = lastArgs.indexOf('service_tier=default');
    expect(settingIdx).toBeGreaterThan(-1);
    expect(overrideIdx).toBeGreaterThan(settingIdx);
  });

  it('defaults to approval_policy=never and sandbox_mode=workspace-write', async () => {
    let lastArgs: string[] = [];
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-defaults' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    // Codex CLI >= 0.174 honors the policy it is given; older CLIs forced `never`.
    expect(lastArgs.filter((arg) => arg.startsWith('approval_policy='))).toEqual([
      'approval_policy=never',
    ]);
    expect(lastArgs).toContain('sandbox_mode=workspace-write');
  });

  it.each(['on-request', 'never'] as const)(
    'sends an explicit approvalMode of %s unchanged',
    async (approvalMode) => {
      let lastArgs: string[] = [];
      const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-explicit' })];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        lastArgs = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never', approvalMode },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(lastArgs.filter((arg) => arg.startsWith('approval_policy='))).toEqual([
        `approval_policy=${approvalMode}`,
      ]);
    },
  );

  it('translates the deprecated approvalMode on-failure to on-request and warns once', async () => {
    let lastArgs: string[] = [];
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-alias' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const warn = vi.fn();
    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        allowNpx: true,
        color: 'never',
        approvalMode: 'on-failure',
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi again' }] as any });

    expect(lastArgs).toContain('approval_policy=on-request');
    expect(lastArgs).not.toContain('approval_policy=on-failure');
    const deprecationWarnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes("approvalMode 'on-failure' is deprecated"),
    );
    expect(deprecationWarnings).toHaveLength(1);
  });

  it('lets an explicit sandboxMode win over the deprecated fullAuto flag', async () => {
    let lastArgs: string[] = [];
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-explicit-sandbox' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never', fullAuto: true, sandboxMode: 'read-only' },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(lastArgs).not.toContain('--full-auto');
    expect(lastArgs).toContain('sandbox_mode=read-only');
    expect(lastArgs).not.toContain('sandbox_mode=workspace-write');
  });

  it('keeps fullAuto precedence over dangerouslyBypassApprovalsAndSandbox', async () => {
    let lastArgs: string[] = [];
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-precedence' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'OK' },
      }),
    ];
    (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
      lastArgs = args;
      return makeMockSpawn(lines, 0)(cmd, args);
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: {
        allowNpx: true,
        color: 'never',
        fullAuto: true,
        dangerouslyBypassApprovalsAndSandbox: true,
      },
    });
    await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

    expect(lastArgs).not.toContain('--full-auto');
    expect(lastArgs).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(lastArgs).toContain('sandbox_mode=workspace-write');
  });

  it('rejects with APICallError on non-zero exit', async () => {
    (childProc as any).__setSpawnMock(makeMockSpawn([], 2));
    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    await expect(
      model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any }),
    ).rejects.toMatchObject({
      name: 'AI_APICallError',
      data: { exitCode: 2 },
    });
  });

  // Note: auth error mapping is covered via error helpers; CLI error path requires real process semantics.

  it('propagates pre-aborted signal reason and kills child', async () => {
    let killed = false;
    (childProc as any).__setSpawnMock((_cmd: string, _args: string[]) => {
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = vi.fn(() => {
        killed = true;
      });
      return child;
    });

    const model = new ExecLanguageModel({
      id: 'gpt-5',
      settings: { allowNpx: true, color: 'never' },
    });
    const ac = new AbortController();
    const reason = new Error('aborted');
    ac.abort(reason);
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        abortSignal: ac.signal,
      }),
    ).rejects.toBe(reason);
    expect(killed).toBe(true);
  });

  describe('Phase 1: constructor-level parameters', () => {
    it('emits -c service_tier="<tier>" as a quoted TOML string when serviceTier is set and omits it otherwise', async () => {
      let seen: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-tier' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        seen = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const fast = new ExecLanguageModel({
        id: 'gpt-6-sol',
        settings: { allowNpx: true, color: 'never', serviceTier: 'fast' },
      });
      await fast.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });
      const tierIdx = seen.indexOf('service_tier="fast"');
      expect(tierIdx).toBeGreaterThan(-1);
      expect(seen[tierIdx - 1]).toBe('-c');

      const catalog = new ExecLanguageModel({
        id: 'gpt-6-sol',
        settings: { allowNpx: true, color: 'never', serviceTier: 'priority' },
      });
      await catalog.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });
      expect(seen).toContain('service_tier="priority"');

      // Numeric- / boolean-looking ids stay TOML strings (unquoted, Codex would
      // load them as an integer / boolean and abort with a config error).
      for (const tier of ['123', 'true', 'a"b']) {
        const odd = new ExecLanguageModel({
          id: 'gpt-6-sol',
          settings: { allowNpx: true, color: 'never', serviceTier: tier },
        });
        await odd.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });
        expect(seen).toContain(`service_tier=${JSON.stringify(tier)}`);
      }

      const standard = new ExecLanguageModel({
        id: 'gpt-6-sol',
        settings: { allowNpx: true, color: 'never' },
      });
      await standard.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });
      expect(seen.join(' ')).not.toContain('service_tier=');
    });

    it('emits -c model_reasoning_* and model_verbosity args when set', async () => {
      let seen: any = { args: [] as string[] };
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-reason' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        seen = { args };
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5-codex',
        settings: {
          allowNpx: true,
          color: 'never',
          reasoningEffort: 'high',
          reasoningSummary: 'detailed',
          modelVerbosity: 'low',
        },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      const a = seen.args as string[];
      expect(a).toContain('-c');
      expect(a).toContain('model_reasoning_effort=high');
      expect(a).toContain('model_reasoning_summary=detailed');
      expect(a).toContain('model_verbosity=low');
    });

    it('emits advanced feature flags (--profile, --oss) and webSearch config', async () => {
      let seen: any = { args: [] as string[] };
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-adv' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        seen = { args };
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          profile: 'production',
          oss: true,
          webSearch: true,
          color: 'never',
        },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      const a = seen.args as string[];
      expect(a).toContain('--profile');
      expect(a).toContain('production');
      expect(a).toContain('--oss');
      expect(a).toContain('tools.web_search=true');
    });

    it('emits MCP stdio server config', async () => {
      let captured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-mcp' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        captured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          mcpServers: {
            files: {
              transport: 'stdio',
              command: 'node',
              args: ['mcp.js'],
              env: { API_KEY: 'abc' },
              cwd: '/tmp/mcp',
              enabled: true,
              startupTimeoutSec: 5,
              toolTimeoutSec: 15,
              enabledTools: ['list'],
              disabledTools: ['write'],
            },
          },
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(captured).toContain('mcp_servers.files.command=node');
      expect(captured).toContain('mcp_servers.files.args=["mcp.js"]');
      expect(captured).toContain('mcp_servers.files.env.API_KEY=abc');
      expect(captured).toContain('mcp_servers.files.cwd=/tmp/mcp');
      expect(captured).toContain('mcp_servers.files.enabled=true');
      expect(captured).toContain('mcp_servers.files.startup_timeout_sec=5');
      expect(captured).toContain('mcp_servers.files.tool_timeout_sec=15');
      expect(captured).toContain('mcp_servers.files.enabled_tools=["list"]');
      expect(captured).toContain('mcp_servers.files.disabled_tools=["write"]');
    });

    it('ignores the deprecated reasoningSummaryFormat and rmcpClient settings and warns once each', async () => {
      const calls: string[][] = [];
      const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-noop' })];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        calls.push(args);
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const warn = vi.fn();
      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          reasoningSummaryFormat: 'experimental',
          rmcpClient: true,
          logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi again' }] as any });

      // Codex CLI >= 0.175 exits with "unknown configuration field" for both keys.
      expect(calls).toHaveLength(2);
      for (const args of calls) {
        expect(args.join(' ')).not.toContain('model_reasoning_summary_format');
        expect(args.join(' ')).not.toContain('features.rmcp_client');
      }
      for (const setting of ['reasoningSummaryFormat', 'rmcpClient']) {
        const warnings = warn.mock.calls.filter((call) =>
          String(call[0]).includes(`${setting} is deprecated`),
        );
        expect(warnings).toHaveLength(1);
      }
    });

    it('ignores reasoningSummaryFormat and rmcpClient supplied per call', async () => {
      let captured: string[] = [];
      const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-noop-call' })];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        captured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never', logger: false },
      });
      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': { reasoningSummaryFormat: 'none', rmcpClient: true },
        },
      });

      expect(captured.join(' ')).not.toContain('model_reasoning_summary_format');
      expect(captured.join(' ')).not.toContain('features.rmcp_client');
    });

    it('only emits -c keys that Codex CLI >= 0.175 accepts, with every setting configured', async () => {
      let captured: string[] = [];
      const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-all-keys' })];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        captured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      // `Required` keeps this exhaustive: a new setting does not compile until it is listed.
      const everySetting: Required<CodexExecSettings> = {
        codexPath: '/usr/local/bin/codex',
        allowNpx: true,
        cwd: tmpdir(),
        addDirs: ['/tmp/lib'],
        env: {},
        color: 'never',
        verbose: false,
        logger: false,
        skipGitRepoCheck: true,
        outputLastMessageFile: join(
          mkdtempSync(join(tmpdir(), 'codex-all-keys-')),
          'last-message.txt',
        ),
        approvalMode: 'never',
        sandboxMode: 'workspace-write',
        fullAuto: false,
        dangerouslyBypassApprovalsAndSandbox: false,
        reasoningEffort: 'medium',
        reasoningSummary: 'auto',
        reasoningSummaryFormat: 'experimental',
        modelVerbosity: 'low',
        serviceTier: 'fast',
        profile: 'production',
        oss: true,
        webSearch: true,
        rmcpClient: true,
        mcpServers: {
          files: {
            transport: 'stdio',
            command: 'node',
            args: ['mcp.js'],
            env: { API_KEY: 'abc' },
            cwd: '/tmp/mcp',
            enabled: true,
            startupTimeoutSec: 5,
            toolTimeoutSec: 15,
            enabledTools: ['list'],
            disabledTools: ['write'],
          },
          docs: {
            transport: 'http',
            url: 'https://mcp.example',
            bearerToken: 'TOKEN',
            httpHeaders: { 'x-tenant': 'acme' },
            envHttpHeaders: { 'x-key': 'DOCS_KEY' },
          },
        },
        // Passed through verbatim, so their keys are the caller's responsibility.
        configOverrides: {},
      };
      const model = new ExecLanguageModel({ id: 'gpt-5', settings: everySetting });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      // Codex CLI >= 0.175 refuses to start when `-c` names a key outside a frozen
      // list (codex-rs/utils/cli/src/legacy_fields.rs, checked at rust-v0.180.0).
      const acceptedKeys = [
        /^(approval_policy|sandbox_mode|service_tier|tools\.web_search)$/,
        /^model_(reasoning_effort|reasoning_summary|verbosity)$/,
        /^mcp_servers\.[^.]+\.(args|bearer_token_env_var|command|cwd|url)$/,
        /^mcp_servers\.[^.]+\.(enabled|enabled_tools|disabled_tools)$/,
        /^mcp_servers\.[^.]+\.(startup_timeout_sec|tool_timeout_sec)$/,
        /^mcp_servers\.[^.]+\.(env|http_headers|env_http_headers)\.[^.]+$/,
      ];
      const emittedKeys = captured
        .filter((_, index) => captured[index - 1] === '-c')
        .map((override) => override.slice(0, override.indexOf('=')));
      expect(emittedKeys).toContain('service_tier');
      expect(emittedKeys).toContain('mcp_servers.docs.env_http_headers.x-key');
      expect(
        emittedKeys.filter((key) => !acceptedKeys.some((pattern) => pattern.test(key))),
      ).toEqual([]);
    });

    it('emits --add-dir for each additional directory', async () => {
      let captured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-add-dir' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        captured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          addDirs: ['../shared', '/tmp/lib'],
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      const addDirFlags = captured.filter((v) => v === '--add-dir');
      expect(addDirFlags).toHaveLength(2);
      expect(captured).toContain('../shared');
      expect(captured).toContain('/tmp/lib');
    });

    it('emits -c for configOverrides with string, number, boolean, and object', async () => {
      let seen: any = { args: [] as string[] };
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-over' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        seen = { args };
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          configOverrides: {
            web_search: 'live',
            hide_agent_reasoning: true,
            model_context_window: 200000,
            sandbox_workspace_write: { network_access: true },
          },
        },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      const a = seen.args as string[];
      expect(a).toContain('web_search=live');
      expect(a).toContain('hide_agent_reasoning=true');
      expect(a).toContain('model_context_window=200000');
      expect(a).toContain('sandbox_workspace_write.network_access=true');
    });

    it('handles deep nesting, arrays, and dotted keys in configOverrides', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-over-2' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          configOverrides: {
            deep: { nested: { value: true } },
            arr: [1, 2],
            'dotted.key': 'val',
          },
        },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(argsCaptured).toContain('deep.nested.value=true');
      expect(argsCaptured).toContain('arr=[1,2]');
      expect(argsCaptured).toContain('dotted.key=val');
    });

    it('rejects invalid configOverrides keys at runtime', async () => {
      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          configOverrides: {
            'bad=key': 'value',
          },
        },
      });

      await expect(
        model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any }),
      ).rejects.toThrow(/Invalid config override key/);
    });

    it('rejects invalid MCP server names at runtime', async () => {
      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          mcpServers: {
            'bad.name': {
              transport: 'stdio',
              command: 'node',
            },
          },
        },
      });

      await expect(
        model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any }),
      ).rejects.toThrow(/Invalid MCP server name/);
    });

    it('keeps reasoning flags when the deprecated fullAuto flag is enabled', async () => {
      let lastArgs: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-fa' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        lastArgs = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never', fullAuto: true, reasoningEffort: 'medium' },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(lastArgs).not.toContain('--full-auto');
      expect(lastArgs).toContain('sandbox_mode=workspace-write');
      expect(lastArgs).toContain('model_reasoning_effort=medium');
    });
  });

  describe('top-level reasoning call option', () => {
    const reasoningLines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-reasoning-option' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'ok' },
      }),
    ];
    const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hi' }] }];

    it('maps top-level reasoning to Codex effort and overrides constructor default', async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never', reasoningEffort: 'low' },
      });
      await model.doGenerate({ prompt, reasoning: 'high' });

      expect(argsCaptured).toContain('model_reasoning_effort=high');
      expect(argsCaptured.join(' ')).not.toContain('model_reasoning_effort=low');
    });

    it('providerOptions reasoningEffort overrides top-level reasoning', async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });
      await model.doGenerate({
        prompt,
        reasoning: 'low',
        providerOptions: { 'codex-cli': { reasoningEffort: 'xhigh' } },
      });

      expect(argsCaptured).toContain('model_reasoning_effort=xhigh');
      expect(argsCaptured.join(' ')).not.toContain('model_reasoning_effort=low');
    });

    it("leaves effort unset for reasoning: 'provider-default'", async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });
      const res = await model.doGenerate({ prompt, reasoning: 'provider-default' });

      expect(argsCaptured.join(' ')).not.toContain('model_reasoning_effort=');
      expect(
        res.warnings.filter((w) => w.type === 'unsupported' && w.feature === 'reasoning'),
      ).toHaveLength(0);
    });

    it('warns and leaves effort unset for unmappable top-level reasoning', async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });
      // Runtime forward-compat: a future reasoning level outside the v4 union.
      const unmappableReasoning = 'extreme' as unknown as LanguageModelV4CallOptions['reasoning'];
      const res = await model.doGenerate({ prompt, reasoning: unmappableReasoning });

      expect(argsCaptured.join(' ')).not.toContain('model_reasoning_effort=');
      const warning = res.warnings.find(
        (w): w is Extract<SharedV4Warning, { type: 'unsupported' }> =>
          w.type === 'unsupported' && w.feature === 'reasoning',
      );
      expect(warning).toBeDefined();
      expect(warning?.details).toContain("'extreme'");
    });

    it('warns and keeps configured effort for unmappable top-level reasoning', async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never', reasoningEffort: 'medium' },
      });
      const unmappableReasoning = 'extreme' as unknown as LanguageModelV4CallOptions['reasoning'];
      const res = await model.doGenerate({ prompt, reasoning: unmappableReasoning });

      expect(argsCaptured).toContain('model_reasoning_effort=medium');
      const warning = res.warnings.find(
        (w): w is Extract<SharedV4Warning, { type: 'unsupported' }> =>
          w.type === 'unsupported' && w.feature === 'reasoning',
      );
      expect(warning?.details).toContain("'extreme'; it will be ignored");
    });

    it('maps the max and ultra efforts (Codex >= 0.149) from settings and providerOptions', async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-6-astra',
        settings: { allowNpx: true, color: 'never', reasoningEffort: 'max' },
      });

      const first = await model.doGenerate({ prompt });
      expect(argsCaptured).toContain('model_reasoning_effort=max');
      expect(first.warnings.filter((w) => w.type === 'unsupported')).toHaveLength(0);

      const second = await model.doGenerate({
        prompt,
        providerOptions: { 'codex-cli': { reasoningEffort: 'ultra' } },
      });
      expect(argsCaptured).toContain('model_reasoning_effort=ultra');
      expect(second.warnings.filter((w) => w.type === 'unsupported')).toHaveLength(0);
    });

    it('accepts ultra through the top-level reasoning option now that Codex supports it', async () => {
      let argsCaptured: string[] = [];
      mockableChildProc.__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(reasoningLines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-6-astra',
        settings: { allowNpx: true, color: 'never' },
      });
      // The AI SDK v7 union stops at 'xhigh'; a caller may still pass the newer
      // Codex levels at runtime and the provider forwards them unchanged.
      const ultra = 'ultra' as unknown as LanguageModelV4CallOptions['reasoning'];
      const res = await model.doGenerate({ prompt, reasoning: ultra });

      expect(argsCaptured).toContain('model_reasoning_effort=ultra');
      expect(res.warnings.filter((w) => w.type === 'unsupported')).toHaveLength(0);
    });
  });

  describe('Phase 2: providerOptions overrides', () => {
    it('overrides constructor serviceTier per call and rejects an empty tier', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-tier-call' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-6-sol',
        settings: { allowNpx: true, color: 'never', serviceTier: 'fast' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            serviceTier: 'default',
          },
        },
      });

      expect(argsCaptured).toContain('service_tier="default"');
      expect(argsCaptured.join(' ')).not.toContain('service_tier="fast"');

      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: 'Hi' }] as any,
          providerOptions: {
            'codex-cli': {
              serviceTier: '',
            },
          },
        }),
      ).rejects.toThrow();
    });

    it('overrides constructor reasoning settings per call', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-phase2' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5-codex',
        settings: {
          allowNpx: true,
          color: 'never',
          reasoningEffort: 'low',
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            reasoningEffort: 'high',
            reasoningSummary: 'detailed',
          },
        },
      });

      expect(argsCaptured).toContain('model_reasoning_effort=high');
      expect(argsCaptured.join(' ')).not.toContain('model_reasoning_effort=low');
      expect(argsCaptured).toContain('model_reasoning_summary=detailed');
    });

    it('merges configOverrides with per-call overrides taking precedence', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-config' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          configOverrides: {
            setting1: 'value1',
            setting2: 'value2',
          },
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            configOverrides: {
              setting2: 'override',
              setting3: 'value3',
            },
          },
        },
      });

      expect(argsCaptured).toContain('setting1=value1');
      expect(argsCaptured).toContain('setting2=override');
      expect(argsCaptured.join(' ')).not.toContain('setting2=value2');
      expect(argsCaptured).toContain('setting3=value3');
    });

    it('merges MCP servers across constructor and providerOptions', async () => {
      let argsCaptured: string[] = [];
      let envCaptured: Record<string, string | undefined> = {};
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-mcp-merge' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[], opts?: { env?: any }) => {
        argsCaptured = args;
        envCaptured = opts?.env ?? {};
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          mcpServers: {
            local: {
              transport: 'stdio',
              command: 'node',
              args: ['base.js'],
              env: { BASE: '1' },
            },
          },
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            mcpServers: {
              local: {
                transport: 'stdio',
                command: 'node',
                args: ['override.js'],
                env: { EXTRA: '2' },
              },
              remote: {
                transport: 'http',
                url: 'https://mcp.example',
                bearerTokenEnvVar: 'MCP_TOKEN',
                httpHeaders: { 'x-debug': '1' },
              },
              direct: {
                transport: 'http',
                url: 'https://direct.example',
                bearerToken: 'DIRECT_TOKEN',
              },
            },
          },
        },
      });

      expect(argsCaptured).toContain('mcp_servers.local.command=node');
      expect(argsCaptured).toContain('mcp_servers.local.args=["override.js"]');
      expect(argsCaptured).toContain('mcp_servers.local.env.BASE=1');
      expect(argsCaptured).toContain('mcp_servers.local.env.EXTRA=2');
      expect(argsCaptured).toContain('mcp_servers.remote.url=https://mcp.example');
      expect(argsCaptured).toContain('mcp_servers.remote.bearer_token_env_var=MCP_TOKEN');
      expect(argsCaptured).toContain('mcp_servers.remote.http_headers.x-debug=1');
      expect(argsCaptured).toContain('mcp_servers.direct.url=https://direct.example');
      // Inline bearer tokens are routed through the child environment, never argv
      expect(argsCaptured).toContain(
        'mcp_servers.direct.bearer_token_env_var=CODEX_MCP_DIRECT_BEARER_TOKEN',
      );
      expect(envCaptured.CODEX_MCP_DIRECT_BEARER_TOKEN).toBe('DIRECT_TOKEN');
      expect(argsCaptured.some((arg) => arg.includes('DIRECT_TOKEN'))).toBe(false);
      expect(argsCaptured.some((arg) => arg.includes('mcp_servers.direct.bearer_token='))).toBe(
        false,
      );
    });

    it('allows clearing stdio MCP args and tool lists with empty arrays', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-mcp-empty' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          mcpServers: {
            local: {
              transport: 'stdio',
              command: 'node',
              args: ['base.js'],
              enabledTools: ['one'],
              disabledTools: ['two'],
            },
          },
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            mcpServers: {
              local: {
                transport: 'stdio',
                command: 'node',
                args: [],
                enabledTools: [],
                disabledTools: [],
              },
            },
          },
        },
      });

      expect(argsCaptured).toContain('mcp_servers.local.args=[]');
      expect(argsCaptured).toContain('mcp_servers.local.enabled_tools=[]');
      expect(argsCaptured).toContain('mcp_servers.local.disabled_tools=[]');
    });

    it('allows clearing HTTP MCP headers with empty objects', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-mcp-http-empty' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          mcpServers: {
            remote: {
              transport: 'http',
              url: 'https://base.example',
              httpHeaders: { 'x-base': '1' },
              envHttpHeaders: { BASE_ENV: 'BASE_ENV' },
            },
          },
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            mcpServers: {
              remote: {
                transport: 'http',
                url: 'https://base.example',
                httpHeaders: {},
                envHttpHeaders: {},
              },
            },
          },
        },
      });

      expect(argsCaptured).toContain('mcp_servers.remote.http_headers={}');
      expect(argsCaptured).toContain('mcp_servers.remote.env_http_headers={}');
    });

    it('clears base bearerToken when overriding with bearerTokenEnvVar (auth bundle replacement)', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-auth-bundle' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          color: 'never',
          mcpServers: {
            remote: {
              transport: 'http',
              url: 'https://api.example.com',
              bearerToken: 'base-token-secret', // Should be cleared
            },
          },
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            mcpServers: {
              remote: {
                transport: 'http',
                url: 'https://api.example.com',
                bearerTokenEnvVar: 'NEW_ENV_VAR', // Should replace the token
              },
            },
          },
        },
      });

      // Should contain the new env var
      expect(argsCaptured).toContain('mcp_servers.remote.bearer_token_env_var=NEW_ENV_VAR');
      // Should NOT contain the old token
      expect(
        argsCaptured.some((arg) =>
          arg.includes('mcp_servers.remote.bearer_token=base-token-secret'),
        ),
      ).toBe(false);
      expect(
        argsCaptured.some((arg) =>
          arg.includes('mcp_servers.remote.http_headers.Authorization=Bearer base-token-secret'),
        ),
      ).toBe(false);
    });

    it('never places inline bearerToken in argv; routes it via the child env', async () => {
      let argsCaptured: string[] = [];
      let envCaptured: Record<string, string | undefined> = {};
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-bearer-env' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[], opts?: { env?: any }) => {
        argsCaptured = args;
        envCaptured = opts?.env ?? {};
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          mcpServers: {
            docs: {
              transport: 'http',
              url: 'https://mcp.example',
              bearerToken: 'sk-mcp-secret',
              httpHeaders: { 'x-debug': '1' },
            },
          },
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(argsCaptured).toContain(
        'mcp_servers.docs.bearer_token_env_var=CODEX_MCP_DOCS_BEARER_TOKEN',
      );
      expect(envCaptured.CODEX_MCP_DOCS_BEARER_TOKEN).toBe('sk-mcp-secret');
      // Non-secret headers still pass through argv; the token never does
      expect(argsCaptured).toContain('mcp_servers.docs.http_headers.x-debug=1');
      expect(argsCaptured.some((arg) => arg.includes('sk-mcp-secret'))).toBe(false);
    });

    it('prefers explicit bearerTokenEnvVar over inline bearerToken when both are set', async () => {
      let argsCaptured: string[] = [];
      let envCaptured: Record<string, string | undefined> = {};
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-bearer-both' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[], opts?: { env?: any }) => {
        argsCaptured = args;
        envCaptured = opts?.env ?? {};
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          mcpServers: {
            docs: {
              transport: 'http',
              url: 'https://mcp.example',
              bearerToken: 'sk-mcp-secret',
              bearerTokenEnvVar: 'MY_TOKEN_VAR',
            },
          },
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(argsCaptured).toContain('mcp_servers.docs.bearer_token_env_var=MY_TOKEN_VAR');
      expect(envCaptured.CODEX_MCP_DOCS_BEARER_TOKEN).toBeUndefined();
      expect(argsCaptured.some((arg) => arg.includes('sk-mcp-secret'))).toBe(false);
    });

    it('lets an explicit Authorization header win over inline bearerToken without leaking the token', async () => {
      let argsCaptured: string[] = [];
      let envCaptured: Record<string, string | undefined> = {};
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-bearer-explicit-auth' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[], opts?: { env?: any }) => {
        argsCaptured = args;
        envCaptured = opts?.env ?? {};
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: {
          allowNpx: true,
          mcpServers: {
            docs: {
              transport: 'http',
              url: 'https://mcp.example',
              bearerToken: 'sk-mcp-secret',
              httpHeaders: { Authorization: 'Basic explicit-credentials' },
            },
          },
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'Hi' }] as any });

      expect(argsCaptured).toContain(
        'mcp_servers.docs.http_headers.Authorization=Basic explicit-credentials',
      );
      expect(
        argsCaptured.some((arg) => arg.includes('mcp_servers.docs.bearer_token_env_var=')),
      ).toBe(false);
      expect(envCaptured.CODEX_MCP_DOCS_BEARER_TOKEN).toBeUndefined();
      expect(argsCaptured.some((arg) => arg.includes('sk-mcp-secret'))).toBe(false);
    });

    it('merges addDirs from providerOptions with constructor settings', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-add-dir-override' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never', addDirs: ['./base'] },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            addDirs: ['../feature'],
          },
        },
      });

      const addDirFlags = argsCaptured.filter((v) => v === '--add-dir');
      expect(addDirFlags).toHaveLength(2);
      expect(argsCaptured).toContain('./base');
      expect(argsCaptured).toContain('../feature');
    });

    it('maps textVerbosity provider option to model_verbosity flag', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-verbosity' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'ok' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            textVerbosity: 'high',
          },
        },
      });

      expect(argsCaptured).toContain('model_verbosity=high');
    });

    it('applies providerOptions during streaming calls', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-stream' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'stream ok' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: 'Hi' }] as any,
        providerOptions: {
          'codex-cli': {
            reasoningEffort: 'medium',
            textVerbosity: 'low',
            serviceTier: 'fast',
          },
        },
      });

      const reader = (stream as any)[Symbol.asyncIterator]();
      for await (const _ of reader) {
        // exhaust stream to ensure spawn completes
      }

      expect(argsCaptured).toContain('model_reasoning_effort=medium');
      expect(argsCaptured).toContain('model_verbosity=low');
      expect(argsCaptured).toContain('service_tier="fast"');
    });
  });

  describe('image argument handling (issue #19)', () => {
    it('adds -- separator before prompt when images are present', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-img' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'I see the image' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      await model.doGenerate({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this image' },
              {
                type: 'image',
                image:
                  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
              },
            ],
          },
        ] as any,
      });

      // Find indices to verify correct ordering
      const separatorIndex = argsCaptured.indexOf('--');
      const lastMessageIndex = argsCaptured.indexOf('--output-last-message');
      const imageIndex = argsCaptured.findIndex((arg) => arg === '--image');

      // Verify -- separator is present when images are used
      expect(separatorIndex).toBeGreaterThan(-1);

      // Verify --image comes before --output-last-message
      expect(imageIndex).toBeLessThan(lastMessageIndex);

      // Verify --output-last-message comes before -- separator
      expect(lastMessageIndex).toBeLessThan(separatorIndex);

      // Verify '-' (stdin marker) is the last argument (after --)
      expect(argsCaptured[separatorIndex + 1]).toBe('-');
      expect(separatorIndex + 1).toBe(argsCaptured.length - 1);
    });

    it('does not add -- separator when no images are present', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-no-img' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'Hello' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Say hi' }] as any,
      });

      // Verify -- separator is NOT present when no images
      expect(argsCaptured.indexOf('--')).toBe(-1);

      // Verify '-' (stdin marker) is the last argument instead of the prompt text
      expect(argsCaptured[argsCaptured.length - 1]).toBe('-');
    });
  });

  describe('stdin prompt passing (Windows command line limit fix)', () => {
    it('passes prompt via stdin instead of command line arguments', async () => {
      let lastChild: any = null;
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-stdin' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'Response' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        const child = makeMockSpawn(lines, 0)(cmd, args);
        lastChild = child;
        return child;
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      const testPrompt = 'This is a test prompt';
      await model.doGenerate({
        prompt: [{ role: 'user', content: testPrompt }] as any,
      });

      // Wait a bit for stdin to be written
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Verify prompt was passed via stdin
      expect(lastChild._stdinData()).toContain(testPrompt);
    });

    it('uses "-" as the positional argument to indicate stdin input', async () => {
      let argsCaptured: string[] = [];
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-stdin-arg' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'OK' },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        argsCaptured = args;
        return makeMockSpawn(lines, 0)(cmd, args);
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'Hello' }] as any,
      });

      // The last argument should be '-' (stdin marker), not the actual prompt
      expect(argsCaptured[argsCaptured.length - 1]).toBe('-');
      // The prompt text should NOT appear in args
      expect(argsCaptured.join(' ')).not.toContain('Hello');
    });

    it('handles long prompts that would exceed Windows command line limits', async () => {
      let lastChild: any = null;
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-long' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'Processed' },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 1000, output_tokens: 10 },
        }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        const child = makeMockSpawn(lines, 0)(cmd, args);
        lastChild = child;
        return child;
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      // Create a prompt longer than Windows command line limit (8191 chars)
      const longPrompt = 'A'.repeat(10000);
      await model.doGenerate({
        prompt: [{ role: 'user', content: longPrompt }] as any,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      // Verify the full prompt was passed via stdin
      expect(lastChild._stdinData()).toContain(longPrompt);
      expect(lastChild._stdinData().length).toBeGreaterThan(10000);
    });

    it('handles special characters (newlines, backticks) correctly', async () => {
      let lastChild: any = null;
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-special' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'OK' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 5 } }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        const child = makeMockSpawn(lines, 0)(cmd, args);
        lastChild = child;
        return child;
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      const specialPrompt = 'Please optimize the sign-in page.\n```tsx\nconst x = `template`;\n```';
      await model.doGenerate({
        prompt: [{ role: 'user', content: specialPrompt }] as any,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      // Verify special characters are preserved in stdin
      const stdinData = lastChild._stdinData();
      expect(stdinData).toContain('Please optimize the sign-in page.');
      expect(stdinData).toContain('```tsx');
      expect(stdinData).toContain('`template`');
    });

    it('passes prompt via stdin in streaming mode', async () => {
      let lastChild: any = null;
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-stream-stdin' }),
        JSON.stringify({
          type: 'item.completed',
          item: { item_type: 'assistant_message', text: 'Streamed' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      ];
      (childProc as any).__setSpawnMock((cmd: string, args: string[]) => {
        const child = makeMockSpawn(lines, 0)(cmd, args);
        lastChild = child;
        return child;
      });

      const model = new ExecLanguageModel({
        id: 'gpt-5',
        settings: { allowNpx: true, color: 'never' },
      });

      const testPrompt = 'Streaming test prompt';
      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: testPrompt }] as any,
      });

      // Exhaust the stream
      const rs = stream as ReadableStream<any>;
      for await (const _ of (rs as any)[Symbol.asyncIterator]()) {
      }

      await new Promise((resolve) => setTimeout(resolve, 10));

      // Verify prompt was passed via stdin in streaming mode
      expect(lastChild._stdinData()).toContain(testPrompt);
    });
  });
});
