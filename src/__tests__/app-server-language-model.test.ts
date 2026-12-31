import { describe, expect, it, vi } from 'vitest';
import { streamText } from 'ai';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import type { TurnStartParams } from '../app-server/protocol/types.js';
import { AppServerLanguageModel } from '../app-server/language-model.js';
import * as imageUtils from '../image-utils.js';
import { SDK_MCP_SERVER_MARKER } from '../tools/sdk-mcp-server.js';

function flush(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeClient extends EventEmitter {
  threadStartCalls: unknown[] = [];
  threadResumeCalls: unknown[] = [];
  turnStartCalls: unknown[] = [];
  turnInterruptCalls: unknown[] = [];

  threadStartImpl?: (params: unknown) => Promise<unknown>;
  threadResumeError?: Error;
  turnStartError?: Error;
  turnStartImpl?: (params: TurnStartParams) => Promise<{ turn: { id: string } }>;
  turnInterruptImpl?: (params: { threadId: string; turnId: string }) => Promise<unknown>;
  withThreadLockCalls: string[] = [];
  withThreadLockImpl?: (threadId: string, fn: () => Promise<unknown>) => Promise<unknown>;
  registerRequestContextCalls: Array<{
    threadId: string;
    context: { handlers: Record<string, unknown>; autoApprove?: boolean };
    contextId: string;
  }> = [];
  bindRequestContextCalls: Array<{ contextId: string; turnId: string }> = [];
  clearRequestContextCalls: string[] = [];
  clearRequestContextForTurnCalls: string[] = [];
  private nextContextId = 1;

  async threadStart(params: unknown) {
    this.threadStartCalls.push(params);
    if (this.threadStartImpl) return await this.threadStartImpl(params);
    return {
      thread: { id: 'thr_new' },
      model: 'gpt-5.3-codex',
      modelProvider: 'openai',
      cwd: '/tmp',
      approvalPolicy: 'never',
      sandbox: { type: 'workspaceWrite' },
      reasoningEffort: null,
    };
  }

  async threadResume(params: unknown) {
    this.threadResumeCalls.push(params);
    if (this.threadResumeError) throw this.threadResumeError;
    const data = params as { threadId: string };
    return {
      thread: { id: data.threadId },
      model: 'gpt-5.3-codex',
      modelProvider: 'openai',
      cwd: '/tmp',
      approvalPolicy: 'never',
      sandbox: { type: 'workspaceWrite' },
      reasoningEffort: null,
    };
  }

  async turnStart(params: TurnStartParams) {
    this.turnStartCalls.push(params);
    if (this.turnStartError) throw this.turnStartError;
    if (this.turnStartImpl) return await this.turnStartImpl(params);

    setTimeout(() => {
      this.emit('notification', 'item/agentMessage/delta', {
        threadId: params.threadId,
        turnId: 'turn_1',
        itemId: 'item_1',
        delta: 'Hello',
      });
      this.emit('notification', 'turn/completed', {
        threadId: params.threadId,
        turn: { id: 'turn_1', items: [], status: 'completed', error: null },
      });
    }, 5);

    return {
      turn: { id: 'turn_1' },
    };
  }

  async turnInterrupt(params: { threadId: string; turnId: string }) {
    this.turnInterruptCalls.push(params);
    if (this.turnInterruptImpl) return await this.turnInterruptImpl(params);
    return {};
  }

  async withThreadLock(_threadId: string, fn: () => Promise<unknown>) {
    this.withThreadLockCalls.push(_threadId);
    if (this.withThreadLockImpl) {
      return await this.withThreadLockImpl(_threadId, fn);
    }
    return await fn();
  }

  registerRequestContext(
    threadId: string,
    context: { handlers: Record<string, unknown>; autoApprove?: boolean },
  ): string {
    const contextId = `ctx_${this.nextContextId++}`;
    this.registerRequestContextCalls.push({ threadId, context, contextId });
    return contextId;
  }

  bindRequestContext(contextId: string, turnId: string) {
    this.bindRequestContextCalls.push({ contextId, turnId });
  }

  clearRequestContext(contextId: string) {
    this.clearRequestContextCalls.push(contextId);
  }

  clearRequestContextForTurn(turnId: string) {
    this.clearRequestContextForTurnCalls.push(turnId);
  }

  hasTurnCompleted(_turnId: string): boolean {
    return false;
  }
}

describe('AppServerLanguageModel', () => {
  it('doGenerate returns content and thread metadata in stateless mode', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
    });

    expect(result.content).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(result.usage.inputTokens.total).toBeUndefined();
    expect(result.usage.outputTokens.total).toBeUndefined();
    expect(result.providerMetadata?.['codex-app-server']).toEqual(
      expect.objectContaining({
        threadId: 'thr_new',
        turnId: 'turn_1',
      }),
    );
    expect(client.threadStartCalls).toHaveLength(1);
  });

  it('passes merged autoApprove into active request context', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { autoApprove: false },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
      providerOptions: { 'codex-app-server': { autoApprove: true } },
    });

    expect(client.registerRequestContextCalls[0]).toEqual({
      threadId: 'thr_new',
      context: { handlers: {}, autoApprove: true },
      contextId: 'ctx_1',
    });
    expect(client.bindRequestContextCalls).toContainEqual({
      contextId: 'ctx_1',
      turnId: 'turn_1',
    });
  });

  it('maps top-level reasoning option to turn effort', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
      reasoning: 'high',
    });

    expect((client.turnStartCalls[0] as TurnStartParams).effort).toBe('high');
  });

  it('prefers providerOptions effort over top-level reasoning', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
      reasoning: 'low',
      providerOptions: { 'codex-app-server': { effort: 'xhigh' } },
    });

    expect((client.turnStartCalls[0] as TurnStartParams).effort).toBe('xhigh');
  });

  it('leaves configured effort untouched for provider-default reasoning', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { effort: 'medium' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
      reasoning: 'provider-default',
    });

    expect((client.turnStartCalls[0] as TurnStartParams).effort).toBe('medium');
  });

  it('leaves configured effort untouched when reasoning is undefined', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { effort: 'minimal' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
    });

    expect((client.turnStartCalls[0] as TurnStartParams).effort).toBe('minimal');
  });

  it('warns and keeps configured effort for unmappable reasoning values', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { effort: 'medium' },
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
      reasoning: 'extreme' as never,
    });

    expect((client.turnStartCalls[0] as TurnStartParams).effort).toBe('medium');
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        type: 'unsupported',
        feature: 'reasoning',
        details: expect.stringContaining("'extreme'; it will be ignored"),
      }),
    );
  });

  it('sends the max and ultra efforts (Codex >= 0.149) to turn/start', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-6-astra',
      client: client as never,
      settings: { effort: 'max' },
    });

    const first = await model.doGenerate({
      prompt: [{ role: 'user', content: 'max effort' }] as never,
    });
    expect((client.turnStartCalls[0] as TurnStartParams).effort).toBe('max');
    expect(first.warnings.filter((w) => w.type === 'unsupported')).toHaveLength(0);

    const second = await model.doGenerate({
      prompt: [{ role: 'user', content: 'ultra effort' }] as never,
      providerOptions: { 'codex-app-server': { effort: 'ultra' } },
    });
    expect((client.turnStartCalls[1] as TurnStartParams).effort).toBe('ultra');
    expect(second.warnings.filter((w) => w.type === 'unsupported')).toHaveLength(0);

    const third = await model.doGenerate({
      prompt: [{ role: 'user', content: 'ultra via top-level reasoning' }] as never,
      providerOptions: { 'codex-app-server': {} },
      reasoning: 'ultra' as never,
    });
    expect((client.turnStartCalls[2] as TurnStartParams).effort).toBe('ultra');
    expect(third.warnings.filter((w) => w.type === 'unsupported')).toHaveLength(0);
  });

  it('doGenerate keeps only the final completed text block when multiple are emitted', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_multi_text_1',
          item: {
            type: 'agentMessage',
            id: 'item_progress_1',
            text: '{"status":"progress"}',
            phase: null,
          },
        });
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_multi_text_1',
          item: {
            type: 'agentMessage',
            id: 'item_final_1',
            text: '{"result":"done"}',
            phase: null,
          },
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_multi_text_1', items: [], status: 'completed', error: null },
        });
      }, 5);

      return { turn: { id: 'turn_multi_text_1' } };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Return JSON only' }] as never,
      responseFormat: {
        type: 'json',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
        },
      } as never,
    });

    expect(result.content).toEqual([{ type: 'text', text: '{"result":"done"}' }]);
  });

  it('doGenerate includes reasoning, tool calls, and tool results in content', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/started', {
          threadId: params.threadId,
          turnId: 'turn_content_1',
          item: {
            type: 'commandExecution',
            id: 'item_cmd_content_1',
            command: 'npm test',
            cwd: '/tmp/project',
            processId: null,
            status: 'inProgress',
            commandActions: [],
            aggregatedOutput: null,
            exitCode: null,
            durationMs: null,
          },
        });
        client.emit('notification', 'reasoningTextDelta', {
          threadId: params.threadId,
          turnId: 'turn_content_1',
          itemId: 'item_reason_content_1',
          delta: 'Thinking',
        });
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_content_1',
          item: {
            type: 'commandExecution',
            id: 'item_cmd_content_1',
            command: 'npm test',
            cwd: '/tmp/project',
            processId: null,
            status: 'completed',
            commandActions: [],
            aggregatedOutput: 'ok',
            exitCode: 0,
            durationMs: 1,
          },
        });
        client.emit('notification', 'item/agentMessage/delta', {
          threadId: params.threadId,
          turnId: 'turn_content_1',
          itemId: 'item_message_content_1',
          delta: 'Done',
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_content_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_content_1' } };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'use tools and explain' }] as never,
    });

    expect(result.content.map((part) => part.type)).toEqual([
      'tool-call',
      'reasoning',
      'tool-result',
      'text',
    ]);

    expect(result.content[0]).toEqual(
      expect.objectContaining({
        type: 'tool-call',
        toolCallId: 'item_cmd_content_1',
        toolName: 'exec',
      }),
    );
    expect(result.content[1]).toEqual(
      expect.objectContaining({
        type: 'reasoning',
        text: 'Thinking',
      }),
    );
    expect(result.content[2]).toEqual(
      expect.objectContaining({
        type: 'tool-result',
        toolCallId: 'item_cmd_content_1',
        toolName: 'exec',
      }),
    );
    expect(result.content[3]).toEqual({
      type: 'text',
      text: 'Done',
    });
  });

  it('maps token usage updates in doGenerate', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'thread/tokenUsage/updated', {
          threadId: params.threadId,
          turnId: 'turn_usage_1',
          tokenUsage: {
            total: {
              totalTokens: 120,
              inputTokens: 70,
              cachedInputTokens: 10,
              outputTokens: 50,
              reasoningOutputTokens: 15,
            },
            last: {
              totalTokens: 120,
              inputTokens: 70,
              cachedInputTokens: 10,
              outputTokens: 50,
              reasoningOutputTokens: 15,
            },
            modelContextWindow: null,
          },
        });
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_usage_1',
          item: { type: 'agentMessage', id: 'item_msg_1', text: 'Done', phase: null },
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_usage_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_usage_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'usage please' }] as never,
    });

    expect(result.usage.inputTokens.total).toBe(70);
    expect(result.usage.inputTokens.cacheRead).toBe(10);
    expect(result.usage.inputTokens.noCache).toBe(60);
    expect(result.usage.outputTokens.total).toBe(50);
    expect(result.usage.outputTokens.reasoning).toBe(15);
  });

  it('sums per-response token usage across a multi-response turn', async () => {
    const client = new FakeClient();
    // `total` is thread-cumulative (includes an earlier turn on a resumed thread);
    // only the per-response `last` breakdowns belong to this call.
    const responses = [
      {
        inputTokens: 1000,
        cachedInputTokens: 800,
        cacheWriteInputTokens: 0,
        outputTokens: 20,
        reasoningOutputTokens: 5,
      },
      {
        inputTokens: 1200,
        cachedInputTokens: 1000,
        cacheWriteInputTokens: 100,
        outputTokens: 30,
        reasoningOutputTokens: 10,
      },
      {
        inputTokens: 1500,
        cachedInputTokens: 1200,
        cacheWriteInputTokens: 0,
        outputTokens: 50,
        reasoningOutputTokens: 15,
      },
    ];
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        const running = {
          totalTokens: 9000,
          inputTokens: 8000,
          cachedInputTokens: 6000,
          cacheWriteInputTokens: 0,
          outputTokens: 1000,
          reasoningOutputTokens: 300,
        };
        for (const last of responses) {
          running.inputTokens += last.inputTokens;
          running.cachedInputTokens += last.cachedInputTokens;
          running.cacheWriteInputTokens += last.cacheWriteInputTokens;
          running.outputTokens += last.outputTokens;
          running.reasoningOutputTokens += last.reasoningOutputTokens;
          running.totalTokens += last.inputTokens + last.outputTokens;
          client.emit('notification', 'thread/tokenUsage/updated', {
            threadId: params.threadId,
            turnId: 'turn_multi',
            tokenUsage: {
              total: { ...running },
              last: { ...last, totalTokens: last.inputTokens + last.outputTokens },
              modelContextWindow: null,
            },
          });
        }
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_multi',
          item: { type: 'agentMessage', id: 'item_msg_multi', text: 'Done', phase: null },
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_multi', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_multi' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'multi-step task' }] as never,
    });

    expect(result.usage.inputTokens).toEqual({
      total: 3700,
      noCache: 600,
      cacheRead: 3000,
      cacheWrite: 100,
    });
    expect(result.usage.outputTokens).toEqual({ total: 100, text: undefined, reasoning: 30 });
    expect(result.usage.raw).toMatchObject({
      totalTokens: 3800,
      inputTokens: 3700,
      cachedInputTokens: 3000,
      cacheWriteInputTokens: 100,
      outputTokens: 100,
      reasoningOutputTokens: 30,
    });
  });

  it('maps failed turn finish reason for context window exceeded', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: {
            id: 'turn_failed_1',
            items: [],
            status: 'failed',
            error: {
              message: 'Too much context',
              codexErrorInfo: 'contextWindowExceeded',
              additionalDetails: null,
            },
          },
        });
      }, 5);
      return { turn: { id: 'turn_failed_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'fail please' }] as never,
    });

    expect(result.finishReason).toEqual({
      unified: 'length',
      raw: 'context_window_exceeded',
    });
  });

  it('passes sanitized output schema to turn/start', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'schema' }] as never,
      responseFormat: {
        type: 'json',
        schema: {
          type: 'object',
          title: 'Should be stripped',
          properties: {
            email: { type: 'string', format: 'email', pattern: '.+@.+' },
          },
        },
      } as never,
    });

    const params = client.turnStartCalls[0] as TurnStartParams & {
      outputSchema?: {
        title?: string;
        properties?: { email?: { format?: string; pattern?: string } };
      };
    };
    expect(params.outputSchema).toEqual({
      type: 'object',
      properties: { email: { type: 'string' } },
    });
  });

  it('maps sandbox policy for both thread and turn wire formats', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        sandboxPolicy: { type: 'workspaceWrite' },
      },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'sandbox normalize' }] as never,
    });

    const threadStart = client.threadStartCalls[0] as { sandbox?: unknown };
    const turnStart = client.turnStartCalls[0] as TurnStartParams & {
      sandboxPolicy?: unknown;
    };
    expect(threadStart.sandbox).toBe('workspace-write');
    expect(turnStart.sandboxPolicy).toEqual({ type: 'workspaceWrite' });
  });

  it('maps sandbox policy string to turn sandbox object', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        sandboxPolicy: 'danger-full-access',
      },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'sandbox string mapping' }] as never,
    });

    const threadStart = client.threadStartCalls[0] as { sandbox?: unknown };
    const turnStart = client.turnStartCalls[0] as TurnStartParams & {
      sandboxPolicy?: unknown;
    };
    expect(threadStart.sandbox).toBe('danger-full-access');
    expect(turnStart.sandboxPolicy).toEqual({ type: 'dangerFullAccess' });
  });

  it('ignores the deprecated rmcpClient setting instead of sending features.rmcp_client', async () => {
    const client = new FakeClient();
    const warn = vi.fn();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        rmcpClient: true,
        configOverrides: { hide_agent_reasoning: true },
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      },
    });

    await model.doGenerate({ prompt: [{ role: 'user', content: 'one' }] as never });
    await model.doGenerate({
      prompt: [{ role: 'user', content: 'two' }] as never,
      providerOptions: { 'codex-app-server': { rmcpClient: false } },
    });

    expect(client.threadStartCalls).toHaveLength(2);
    for (const call of client.threadStartCalls) {
      expect((call as { config?: unknown }).config).toEqual({ hide_agent_reasoning: true });
    }
    const deprecationWarnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes('rmcpClient is deprecated'),
    );
    expect(deprecationWarnings).toHaveLength(1);
  });

  describe('approval policy mapping (codex >= 0.144 wire format)', () => {
    function createLogger() {
      return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    }

    it('translates deprecated on-failure to on-request on thread/start and turn/start and warns once per instance', async () => {
      const client = new FakeClient();
      const logger = createLogger();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-astra',
        client: client as never,
        settings: { approvalPolicy: 'on-failure', logger },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'one' }] as never });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'two' }] as never });

      for (const call of client.threadStartCalls) {
        expect((call as { approvalPolicy?: unknown }).approvalPolicy).toBe('on-request');
      }
      for (const call of client.turnStartCalls) {
        expect((call as TurnStartParams).approvalPolicy).toBe('on-request');
      }
      const deprecationWarnings = logger.warn.mock.calls.filter((call) =>
        String(call[0]).includes("approvalPolicy 'on-failure' is deprecated"),
      );
      expect(deprecationWarnings).toHaveLength(1);
    });

    it('translates the legacy reject policy to an inverted granular policy', async () => {
      const client = new FakeClient();
      const logger = createLogger();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-astra',
        client: client as never,
        settings: {
          approvalPolicy: {
            reject: { sandbox_approval: true, rules: false, mcp_elicitations: true },
          },
          logger,
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'reject' }] as never });

      const expected = {
        granular: {
          sandbox_approval: false,
          rules: true,
          mcp_elicitations: false,
          skill_approval: true,
          request_permissions: true,
        },
      };
      expect((client.threadStartCalls[0] as { approvalPolicy?: unknown }).approvalPolicy).toEqual(
        expected,
      );
      expect((client.turnStartCalls[0] as TurnStartParams).approvalPolicy).toEqual(expected);
      expect(
        logger.warn.mock.calls.some((call) =>
          String(call[0]).includes('approvalPolicy { reject } is deprecated'),
        ),
      ).toBe(true);
    });

    it('passes current policies (granular object and plain strings) through unchanged', async () => {
      const client = new FakeClient();
      const logger = createLogger();
      const granular = {
        granular: {
          sandbox_approval: true,
          rules: false,
          mcp_elicitations: true,
          skill_approval: false,
          request_permissions: true,
        },
      };
      const model = new AppServerLanguageModel({
        id: 'gpt-6-astra',
        client: client as never,
        settings: { approvalPolicy: granular, logger },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'granular' }] as never });
      await model.doGenerate({
        prompt: [{ role: 'user', content: 'never' }] as never,
        providerOptions: { 'codex-app-server': { approvalPolicy: 'never' } },
      });

      expect((client.threadStartCalls[0] as { approvalPolicy?: unknown }).approvalPolicy).toEqual(
        granular,
      );
      expect((client.turnStartCalls[0] as TurnStartParams).approvalPolicy).toEqual(granular);
      expect((client.turnStartCalls[1] as TurnStartParams).approvalPolicy).toBe('never');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('translates on-failure supplied through providerOptions and on thread/resume', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-astra',
        client: client as never,
        settings: { logger: false },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'resume' }] as never,
        providerOptions: {
          'codex-app-server': { threadId: 'thr_existing', approvalPolicy: 'on-failure' },
        },
      });

      expect((client.threadResumeCalls[0] as { approvalPolicy?: unknown }).approvalPolicy).toBe(
        'on-request',
      );
      expect((client.turnStartCalls[0] as TurnStartParams).approvalPolicy).toBe('on-request');
    });

    it('applies the translated policy to session default turn params (injectMessage)', async () => {
      const client = new FakeClient();
      let session: { injectMessage: (content: string) => Promise<void> } | undefined;
      const model = new AppServerLanguageModel({
        id: 'gpt-6-astra',
        client: client as never,
        settings: {
          approvalPolicy: 'on-failure',
          logger: false,
          onSessionCreated: (created) => {
            session = created as typeof session;
          },
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'start' }] as never });
      await session?.injectMessage('follow-up');

      expect(client.turnStartCalls).toHaveLength(2);
      for (const call of client.turnStartCalls) {
        expect((call as TurnStartParams).approvalPolicy).toBe('on-request');
      }
    });
  });

  describe('approvals reviewer (codex >= 0.180 reviews approvals automatically by default)', () => {
    type ReviewerParams = { approvalsReviewer?: unknown; config?: unknown };

    it('pins approvals to the client on thread/start and thread/resume, but not on turn/start', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'new thread' }] as never });
      await model.doGenerate({
        prompt: [{ role: 'user', content: 'resumed thread' }] as never,
        providerOptions: { 'codex-app-server': { threadId: 'thr_existing' } },
      });

      expect((client.threadStartCalls[0] as ReviewerParams).approvalsReviewer).toBe('user');
      expect((client.threadResumeCalls[0] as ReviewerParams).approvalsReviewer).toBe('user');
      // A managed policy that disallows 'user' degrades to a warning on the thread
      // requests, but would fail turn/start.
      expect(client.turnStartCalls).toHaveLength(2);
      for (const call of client.turnStartCalls) {
        expect((call as ReviewerParams).approvalsReviewer).toBeUndefined();
      }
    });

    it.each(['auto_review', 'user'] as const)(
      'sends an explicit %s on thread/start, thread/resume and every turn/start',
      async (approvalsReviewer) => {
        const client = new FakeClient();
        let session: { injectMessage: (content: string) => Promise<void> } | undefined;
        const model = new AppServerLanguageModel({
          id: 'gpt-6-sol',
          client: client as never,
          settings: {
            approvalsReviewer,
            onSessionCreated: (created) => {
              session = created as typeof session;
            },
          },
        });

        await model.doGenerate({ prompt: [{ role: 'user', content: 'new thread' }] as never });
        await session?.injectMessage('follow-up');
        await model.doGenerate({
          prompt: [{ role: 'user', content: 'resumed thread' }] as never,
          providerOptions: { 'codex-app-server': { threadId: 'thr_existing' } },
        });

        expect(client.turnStartCalls).toHaveLength(3);
        for (const call of [
          client.threadStartCalls[0],
          client.threadResumeCalls[0],
          ...client.turnStartCalls,
        ]) {
          expect((call as ReviewerParams).approvalsReviewer).toBe(approvalsReviewer);
        }
      },
    );

    it('leaves the choice to configOverrides.approvals_reviewer when that is set', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { configOverrides: { approvals_reviewer: 'auto_review' } },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'override' }] as never });

      const threadStart = client.threadStartCalls[0] as ReviewerParams;
      expect(threadStart.approvalsReviewer).toBeUndefined();
      expect(threadStart.config).toEqual({ approvals_reviewer: 'auto_review' });
    });
  });

  describe('service tier (fast mode)', () => {
    it('sends serviceTier on thread/start and turn/start when configured', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { serviceTier: 'fast' },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'fast please' }] as never });

      expect((client.threadStartCalls[0] as { serviceTier?: unknown }).serviceTier).toBe('fast');
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTier).toBe('fast');
    });

    it('omits serviceTier from thread/start and turn/start when unset', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'standard' }] as never });

      expect((client.threadStartCalls[0] as { serviceTier?: unknown }).serviceTier).toBeUndefined();
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTier).toBeUndefined();
      expect(JSON.stringify(client.threadStartCalls[0])).not.toContain('serviceTier');
      expect(JSON.stringify(client.turnStartCalls[0])).not.toContain('serviceTier');
    });

    it('sends a per-call serviceTier only as serviceTierForTurn and accepts catalog tiers', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { serviceTier: 'fast' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'standard for this call' }] as never,
        providerOptions: { 'codex-app-server': { serviceTier: 'default' } },
      });
      await model.doGenerate({
        prompt: [{ role: 'user', content: 'catalog tier' }] as never,
        providerOptions: { 'codex-app-server': { serviceTier: 'priority' } },
      });

      // The thread default stays the model-level tier; the override is per turn.
      expect((client.threadStartCalls[0] as { serviceTier?: unknown }).serviceTier).toBe('fast');
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTier).toBe('fast');
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTierForTurn).toBe('default');
      expect((client.threadStartCalls[1] as { serviceTier?: unknown }).serviceTier).toBe('fast');
      expect((client.turnStartCalls[1] as TurnStartParams).serviceTier).toBe('fast');
      expect((client.turnStartCalls[1] as TurnStartParams).serviceTierForTurn).toBe('priority');
    });

    it('omits serviceTierForTurn when no per-call serviceTier is given', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { serviceTier: 'fast' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'model tier' }] as never,
        providerOptions: { 'codex-app-server': { effort: 'low' } },
      });

      expect(JSON.stringify(client.turnStartCalls[0])).not.toContain('serviceTierForTurn');
    });

    it('keeps a per-call serviceTier off the thread for an explicit threadId', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'resume fast' }] as never,
        providerOptions: {
          'codex-app-server': { threadId: 'thr_existing', serviceTier: 'fast' },
        },
      });

      expect(client.threadStartCalls).toHaveLength(0);
      expect(
        (client.threadResumeCalls[0] as { serviceTier?: unknown }).serviceTier,
      ).toBeUndefined();
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTier).toBeUndefined();
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTierForTurn).toBe('fast');
    });

    it('does not leak a first-call per-call tier into later persistent turns', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { threadMode: 'persistent' },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'first, fast' }] as never,
        providerOptions: { 'codex-app-server': { serviceTier: 'fast' } },
      });
      await model.doGenerate({ prompt: [{ role: 'user', content: 'second' }] as never });

      // The per-call tier never becomes the persistent thread's default...
      expect((client.threadStartCalls[0] as { serviceTier?: unknown }).serviceTier).toBeUndefined();
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTier).toBeUndefined();
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTierForTurn).toBe('fast');
      // ...and the next call on the same thread sends no tier at all.
      expect(
        (client.threadResumeCalls[0] as { serviceTier?: unknown }).serviceTier,
      ).toBeUndefined();
      expect(JSON.stringify(client.turnStartCalls[1])).not.toContain('serviceTier');
    });

    it('keeps the model-level tier on persistent resume when one call overrides it', async () => {
      const client = new FakeClient();
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: { threadMode: 'persistent', serviceTier: 'fast' },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'first' }] as never });
      await model.doGenerate({
        prompt: [{ role: 'user', content: 'second' }] as never,
        providerOptions: { 'codex-app-server': { serviceTier: 'default' } },
      });

      expect((client.threadStartCalls[0] as { serviceTier?: unknown }).serviceTier).toBe('fast');
      expect((client.turnStartCalls[0] as TurnStartParams).serviceTier).toBe('fast');
      expect((client.threadResumeCalls[0] as { serviceTier?: unknown }).serviceTier).toBe('fast');
      expect((client.turnStartCalls[1] as TurnStartParams).serviceTier).toBe('fast');
      expect((client.turnStartCalls[1] as TurnStartParams).serviceTierForTurn).toBe('default');
    });

    it('never captures a per-call tier in a cached persistent session (injectMessage)', async () => {
      const client = new FakeClient();
      let session: { injectMessage: (content: string) => Promise<void> } | undefined;
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: {
          threadMode: 'persistent',
          logger: false,
          onSessionCreated: (created) => {
            session = created as typeof session;
          },
        },
      });

      await model.doGenerate({
        prompt: [{ role: 'user', content: 'fast once' }] as never,
        providerOptions: { 'codex-app-server': { serviceTier: 'fast' } },
      });
      await model.doGenerate({
        prompt: [{ role: 'user', content: 'standard once' }] as never,
        providerOptions: { 'codex-app-server': { serviceTier: 'default' } },
      });
      await session?.injectMessage('follow-up');

      expect(client.turnStartCalls).toHaveLength(3);
      expect(JSON.stringify(client.turnStartCalls[2])).not.toContain('serviceTier');
    });

    it('applies serviceTier to session default turn params (injectMessage)', async () => {
      const client = new FakeClient();
      let session: { injectMessage: (content: string) => Promise<void> } | undefined;
      const model = new AppServerLanguageModel({
        id: 'gpt-6-sol',
        client: client as never,
        settings: {
          serviceTier: 'fast',
          logger: false,
          onSessionCreated: (created) => {
            session = created as typeof session;
          },
        },
      });

      await model.doGenerate({ prompt: [{ role: 'user', content: 'start' }] as never });
      await session?.injectMessage('follow-up');

      expect(client.turnStartCalls).toHaveLength(2);
      for (const call of client.turnStartCalls) {
        expect((call as TurnStartParams).serviceTier).toBe('fast');
      }
    });
  });

  it('uses thread resume when threadId is provided and only sends last user message', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const result = await model.doGenerate({
      prompt: [
        { role: 'system', content: 'Resume system guidance' },
        { role: 'user', content: 'First' },
        { role: 'assistant', content: 'ignored assistant history' },
        { role: 'user', content: 'Second' },
      ] as never,
      providerOptions: { 'codex-app-server': { threadId: 'thr_existing' } },
    });

    expect(client.threadResumeCalls).toHaveLength(1);
    const resumeCall = client.threadResumeCalls[0] as {
      threadId: string;
      developerInstructions?: string;
    };
    expect(resumeCall.threadId).toBe('thr_existing');
    expect(resumeCall.developerInstructions).toBe('Resume system guidance');
    const firstInput = ((client.turnStartCalls[0] as TurnStartParams).input[0] as { text?: string })
      .text;
    expect(firstInput).toBe('Second');
    expect(
      result.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('Stateful mode ignores earlier prompt messages'),
      ),
    ).toBe(true);
  });

  it('converts mixed stateless transcript parts into turn/start text input', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    await model.doGenerate({
      prompt: [
        { role: 'system', content: 'System A' },
        { role: 'system', content: 'System B' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'User says hi' },
            { type: 'file', mediaType: 'image/png', data: 'data:image/png;base64,AAAA' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Thinking' },
            { type: 'tool-call', toolName: 'search', toolCallId: 'call_1', input: { q: 'hello' } },
            {
              type: 'tool-result',
              toolName: 'search',
              toolCallId: 'call_1',
              output: { type: 'text', value: 'world' },
            },
          ],
        },
      ] as never,
    });

    const threadStart = client.threadStartCalls[0] as { developerInstructions?: string };
    const turnStart = client.turnStartCalls[0] as TurnStartParams;
    const promptText = (turnStart.input[0] as { text?: string })?.text ?? '';

    expect(threadStart.developerInstructions).toBe('System A\n\nSystem B');
    expect(promptText).toContain('User: User says hi');
    expect(promptText).toContain('[1 image attached]');
    expect(promptText).toContain('Assistant Reasoning: Thinking');
    expect(promptText).toContain('Tool Call (search): {"q":"hello"}');
    expect(promptText).toContain('Tool Result (search): world');
  });

  it('doStream emits text deltas and finish', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'Stream please' }] as never,
    });

    const parts: unknown[] = [];
    for await (const part of stream as AsyncIterable<unknown>) {
      parts.push(part);
    }

    expect(
      parts.some((part) => {
        const data = part as { type?: string; delta?: string };
        return data.type === 'text-delta' && data.delta === 'Hello';
      }),
    ).toBe(true);
    expect(
      parts.some((part) => {
        const data = part as { type?: string };
        return data.type === 'finish';
      }),
    ).toBe(true);
    const finish = parts.find((part) => (part as { type?: string }).type === 'finish') as
      | { usage?: { inputTokens?: { total?: number }; outputTokens?: { total?: number } } }
      | undefined;
    expect(finish?.usage?.inputTokens?.total).toBeUndefined();
    expect(finish?.usage?.outputTokens?.total).toBeUndefined();
  });

  it('doStream in json mode emits only the final text block', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_json_stream_1',
          item: { type: 'agentMessage', id: 'item_progress', text: '{"status":"progress"}' },
        });
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_json_stream_1',
          item: { type: 'agentMessage', id: 'item_final', text: '{"result":"done"}' },
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_json_stream_1', items: [], status: 'completed', error: null },
        });
      }, 5);

      return { turn: { id: 'turn_json_stream_1' } };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'JSON only' }] as never,
      responseFormat: {
        type: 'json',
        schema: {
          type: 'object',
          properties: { result: { type: 'string' } },
        },
      } as never,
    });

    let aggregated = '';
    for await (const part of stream as AsyncIterable<unknown>) {
      if ((part as { type?: string }).type === 'text-delta') {
        aggregated += (part as { delta?: string }).delta ?? '';
      }
    }

    expect(aggregated).toBe('{"result":"done"}');
  });

  it('doStream maps tool events and usage updates', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/started', {
          threadId: params.threadId,
          turnId: 'turn_tool_1',
          item: {
            type: 'commandExecution',
            id: 'item_cmd_1',
            command: 'npm test',
            cwd: '/tmp/project',
            processId: null,
            status: 'inProgress',
            commandActions: [],
            aggregatedOutput: null,
            exitCode: null,
            durationMs: null,
          },
        });
        client.emit('notification', 'thread/tokenUsage/updated', {
          threadId: params.threadId,
          turnId: 'turn_tool_1',
          tokenUsage: {
            total: {
              totalTokens: 25,
              inputTokens: 10,
              cachedInputTokens: 2,
              outputTokens: 15,
              reasoningOutputTokens: 4,
            },
            last: {
              totalTokens: 25,
              inputTokens: 10,
              cachedInputTokens: 2,
              outputTokens: 15,
              reasoningOutputTokens: 4,
            },
            modelContextWindow: null,
          },
        });
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_tool_1',
          item: {
            type: 'commandExecution',
            id: 'item_cmd_1',
            command: 'npm test',
            cwd: '/tmp/project',
            processId: null,
            status: 'completed',
            commandActions: [],
            aggregatedOutput: 'ok',
            exitCode: 0,
            durationMs: 1,
          },
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_tool_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_tool_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'use tools' }] as never,
    });

    const parts: unknown[] = [];
    for await (const part of stream as AsyncIterable<unknown>) {
      parts.push(part);
    }

    expect(
      parts.some((part) => {
        const data = part as { type?: string; toolName?: string };
        return data.type === 'tool-call' && data.toolName === 'exec';
      }),
    ).toBe(true);
    expect(
      parts.some((part) => {
        const data = part as { type?: string; toolName?: string };
        return data.type === 'tool-result' && data.toolName === 'exec';
      }),
    ).toBe(true);

    const finish = parts.find((part) => (part as { type?: string }).type === 'finish') as
      | {
          usage?: { inputTokens?: { total?: number }; outputTokens?: { total?: number } };
          providerMetadata?: {
            'codex-app-server'?: {
              toolExecutionStats?: { totalCalls?: number; byType?: { exec?: number } };
            };
          };
        }
      | undefined;
    expect(finish?.usage?.inputTokens?.total).toBe(10);
    expect(finish?.usage?.outputTokens?.total).toBe(15);
    expect(finish?.providerMetadata?.['codex-app-server']?.toolExecutionStats?.totalCalls).toBe(1);
    expect(finish?.providerMetadata?.['codex-app-server']?.toolExecutionStats?.byType?.exec).toBe(
      1,
    );
  });

  it('marks provider-executed app-server tools dynamic for AI SDK UI streams', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/started', {
          threadId: params.threadId,
          turnId: 'turn_web_ui_1',
          item: {
            type: 'webSearch',
            id: 'ws_ui_1',
            query: 'latest United States news',
            action: { type: 'search', queries: ['latest United States news'] },
          },
        });
        client.emit('notification', 'item/completed', {
          threadId: params.threadId,
          turnId: 'turn_web_ui_1',
          item: {
            type: 'webSearch',
            id: 'ws_ui_1',
            query: 'latest United States news',
            action: { type: 'search', queries: ['latest United States news'] },
          },
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_web_ui_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_web_ui_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const result = streamText({
      model: model as never,
      prompt: 'Use web search for current news.',
    });

    const parts: unknown[] = [];
    for await (const part of result.toUIMessageStream()) {
      parts.push(part);
    }

    expect(JSON.stringify(parts)).not.toContain('Model tried to call unavailable tool');
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-input-start',
        toolName: 'web_search',
        providerExecuted: true,
        dynamic: true,
      }),
    );
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-input-available',
        toolName: 'web_search',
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

  it('doStream maps failed finish reason for usage limit exceeded', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: {
            id: 'turn_failed_stream_1',
            items: [],
            status: 'failed',
            error: {
              message: 'usage capped',
              codexErrorInfo: 'usageLimitExceeded',
              additionalDetails: null,
            },
          },
        });
      }, 5);
      return { turn: { id: 'turn_failed_stream_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'stream fail' }] as never,
    });
    const parts: unknown[] = [];
    for await (const part of stream as AsyncIterable<unknown>) {
      parts.push(part);
    }

    const finish = parts.find((part) => (part as { type?: string }).type === 'finish') as
      | { finishReason?: unknown }
      | undefined;
    expect(finish?.finishReason).toEqual({
      unified: 'length',
      raw: 'usage_limit_exceeded',
    });
  });

  it('emits raw chunks when includeRawChunks is enabled', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/agentMessage/delta', {
          threadId: params.threadId,
          turnId: 'turn_raw_1',
          itemId: 'item_raw_1',
          delta: 'raw text',
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_raw_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_raw_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'raw please' }] as never,
      includeRawChunks: true,
    });

    const parts: unknown[] = [];
    for await (const part of stream as AsyncIterable<unknown>) {
      parts.push(part);
    }

    const rawParts = parts.filter((part) => (part as { type?: string }).type === 'raw') as Array<{
      rawValue?: { method?: string };
    }>;
    expect(rawParts.length).toBeGreaterThan(0);
    expect(rawParts.some((part) => part.rawValue?.method === 'item/agentMessage/delta')).toBe(true);

    const threadStart = client.threadStartCalls[0] as { experimentalRawEvents?: boolean };
    expect(threadStart.experimentalRawEvents).toBe(true);
  });

  it('uses settings includeRawChunks as default when per-call option is absent', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/agentMessage/delta', {
          threadId: params.threadId,
          turnId: 'turn_raw_default_1',
          itemId: 'item_raw_default_1',
          delta: 'raw from defaults',
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_raw_default_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_raw_default_1' } };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { includeRawChunks: true },
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'raw default please' }] as never,
    });

    const parts: Array<{ type?: string }> = [];
    for await (const part of stream as AsyncIterable<{ type?: string }>) {
      parts.push(part);
    }

    expect(parts.some((part) => part.type === 'raw')).toBe(true);
  });

  it('streams reasoning lifecycle parts from reasoning deltas', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'reasoningTextDelta', {
          threadId: params.threadId,
          turnId: 'turn_reason_1',
          itemId: 'item_reason_1',
          delta: 'Thinking...',
        });
        client.emit('notification', 'reasoningSummaryTextDelta', {
          threadId: params.threadId,
          turnId: 'turn_reason_1',
          itemId: 'item_reason_1',
          delta: 'Summary',
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_reason_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_reason_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'reason please' }] as never,
    });

    const parts: Array<{ type?: string }> = [];
    for await (const part of stream as AsyncIterable<{ type?: string }>) {
      parts.push(part);
    }

    expect(parts.some((part) => part.type === 'reasoning-start')).toBe(true);
    expect(parts.some((part) => part.type === 'reasoning-delta')).toBe(true);
    expect(parts.some((part) => part.type === 'reasoning-end')).toBe(true);
  });

  it('emits tool-approval-request on approval server requests', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit(
          'server-request',
          'item/commandExecution/requestApproval',
          {
            threadId: params.threadId,
            turnId: 'turn_approval_1',
            itemId: 'item_approval_1',
            command: 'npm test',
          },
          101,
        );
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_approval_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_approval_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'approval event' }] as never,
    });

    const parts: unknown[] = [];
    for await (const part of stream as AsyncIterable<unknown>) {
      parts.push(part);
    }

    expect(
      parts.some((part) => {
        const p = part as { type?: string; approvalId?: string };
        return p.type === 'tool-approval-request' && p.approvalId === 'item_approval_1';
      }),
    ).toBe(true);
  });

  it('reuses persistent thread automatically when threadMode is persistent', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });
    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Second' }] as never,
    });

    expect(client.threadStartCalls).toHaveLength(1);
    expect(client.threadResumeCalls).toHaveLength(1);
    expect((client.threadResumeCalls[0] as { threadId: string }).threadId).toBe('thr_new');
  });

  it('serializes first persistent thread creation across concurrent calls and reapplies thread settings on resume', async () => {
    const client = new FakeClient();
    let createdThreadCounter = 0;
    client.threadStartImpl = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      createdThreadCounter += 1;
      return {
        thread: { id: `thr_created_${createdThreadCounter}` },
        model: 'gpt-5.3-codex',
        modelProvider: 'openai',
        cwd: '/tmp',
        approvalPolicy: 'never',
        sandbox: { type: 'workspaceWrite' },
        reasoningEffort: null,
      };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent' },
    });

    const firstPromise = model.doGenerate({
      prompt: [{ role: 'user', content: 'First concurrent' }] as never,
    });
    await flush(1);
    const secondPromise = model.doGenerate({
      prompt: [
        { role: 'user', content: 'Older concurrent history' },
        { role: 'assistant', content: 'Assistant history' },
        { role: 'user', content: 'Second concurrent' },
      ] as never,
      providerOptions: {
        'codex-app-server': {
          configOverrides: { race_token: 'second-call' },
          baseInstructions: 'second-base',
          developerInstructions: 'second-dev',
        },
      },
    });

    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(client.threadStartCalls).toHaveLength(1);
    expect(client.threadResumeCalls).toHaveLength(1);
    const resumeCall = client.threadResumeCalls[0] as {
      threadId: string;
      config?: Record<string, unknown>;
      baseInstructions?: string;
      developerInstructions?: string;
    };
    expect(resumeCall.threadId).toBe('thr_created_1');
    expect(resumeCall.config?.race_token).toBe('second-call');
    expect(resumeCall.baseInstructions).toBe('second-base');
    expect(resumeCall.developerInstructions).toBe('second-dev');

    const firstThreadId = (first.providerMetadata?.['codex-app-server'] as { threadId?: string })
      ?.threadId;
    const secondThreadId = (second.providerMetadata?.['codex-app-server'] as { threadId?: string })
      ?.threadId;
    expect(firstThreadId).toBe('thr_created_1');
    expect(secondThreadId).toBe('thr_created_1');
    expect(client.withThreadLockCalls).toEqual(['thr_created_1', 'thr_created_1']);

    const secondTurnInput = (
      (client.turnStartCalls[1] as TurnStartParams).input[0] as {
        text?: string;
      }
    ).text;
    expect(secondTurnInput).toBe('Second concurrent');
  });

  it('throws clear stale-thread error when persistent thread resume fails', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });

    client.threadResumeError = new Error('thread not found');
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Second' }] as never,
      }),
    ).rejects.toThrow(
      "Thread 'thr_new' not found after server restart. Create a new thread by omitting threadId.",
    );
    expect(client.threadStartCalls).toHaveLength(1);
  });

  it('clears cached persistent thread after stale failure so next call can start a fresh thread', async () => {
    const client = new FakeClient();
    let startedThreads = 0;
    client.threadStartImpl = async () => {
      startedThreads += 1;
      return {
        thread: { id: `thr_new_${startedThreads}` },
        model: 'gpt-5.3-codex',
        modelProvider: 'openai',
        cwd: '/tmp',
        approvalPolicy: 'never',
        sandbox: { type: 'workspaceWrite' },
        reasoningEffort: null,
      };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });

    client.threadResumeError = new Error('thread not found');
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Second' }] as never,
      }),
    ).rejects.toThrow(
      "Thread 'thr_new_1' not found after server restart. Create a new thread by omitting threadId.",
    );

    client.threadResumeError = undefined;
    const recovered = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Third' }] as never,
    });

    expect(client.threadStartCalls).toHaveLength(2);
    expect(client.threadResumeCalls).toHaveLength(1);
    expect(
      (recovered.providerMetadata?.['codex-app-server'] as { threadId?: string } | undefined)
        ?.threadId,
    ).toBe('thr_new_2');
  });

  it('clears cached persistent thread after stale turn-start failure so next call can start a fresh thread', async () => {
    const client = new FakeClient();
    let startedThreads = 0;
    client.threadStartImpl = async () => {
      startedThreads += 1;
      return {
        thread: { id: `thr_new_${startedThreads}` },
        model: 'gpt-5.3-codex',
        modelProvider: 'openai',
        cwd: '/tmp',
        approvalPolicy: 'never',
        sandbox: { type: 'workspaceWrite' },
        reasoningEffort: null,
      };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });

    client.turnStartError = new Error('thread not found');
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Second' }] as never,
      }),
    ).rejects.toThrow(
      "Thread 'thr_new_1' not found after server restart. Create a new thread by omitting threadId.",
    );

    client.turnStartError = undefined;
    const recovered = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Third' }] as never,
    });

    expect(client.threadStartCalls).toHaveLength(2);
    expect(client.threadResumeCalls).toHaveLength(1);
    expect(
      (recovered.providerMetadata?.['codex-app-server'] as { threadId?: string } | undefined)
        ?.threadId,
    ).toBe('thr_new_2');
  });

  it('fails fast for concurrent stale persistent-thread resumes without creating replacement threads', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent' },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });

    client.threadResumeError = new Error('thread not found');
    const [first, second] = await Promise.allSettled([
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Second' }] as never,
      }),
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Third' }] as never,
      }),
    ]);

    expect(first.status).toBe('rejected');
    expect(second.status).toBe('rejected');
    if (first.status === 'rejected') {
      expect(String(first.reason)).toContain("Thread 'thr_new' not found");
    }
    if (second.status === 'rejected') {
      expect(String(second.reason)).toContain("Thread 'thr_new' not found");
    }
    expect(client.threadStartCalls).toHaveLength(1);
    expect(client.threadResumeCalls).toHaveLength(2);
  });

  it('releases request-scoped SDK MCP servers after a stateless turn completes', async () => {
    const client = new FakeClient();
    const sdkServer = {
      [SDK_MCP_SERVER_MARKER]: true as const,
      name: 'math-tools',
      tools: [],
      _start: vi.fn(async () => ({ transport: 'http', url: 'http://127.0.0.1:43210' })),
      _stop: vi.fn(async () => undefined),
    };
    const onUsed = vi.fn();
    const onReleased = vi.fn();

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        mcpServers: {
          math: sdkServer as never,
        },
      },
      onSdkMcpServerUsed: onUsed,
      onSdkMcpServerReleased: onReleased,
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Use tool if needed and say hello' }] as never,
    });

    expect(sdkServer._start).toHaveBeenCalledTimes(1);
    expect(onUsed).toHaveBeenCalledWith(sdkServer, 'request');
    expect(onReleased).toHaveBeenCalledWith(sdkServer);
  });

  it('releases already-started request-scoped SDK MCP servers when resolveConfig fails', async () => {
    const client = new FakeClient();
    const startedServer = {
      [SDK_MCP_SERVER_MARKER]: true as const,
      name: 'started-tools',
      tools: [],
      _start: vi.fn(async () => ({ transport: 'http', url: 'http://127.0.0.1:43210' })),
      _stop: vi.fn(async () => undefined),
    };
    const failingServer = {
      [SDK_MCP_SERVER_MARKER]: true as const,
      name: 'failing-tools',
      tools: [],
      _start: vi.fn(async () => {
        throw new Error('failed to start second server');
      }),
      _stop: vi.fn(async () => undefined),
    };
    const onUsed = vi.fn();
    const onReleased = vi.fn();

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        mcpServers: {
          first: startedServer as never,
          second: failingServer as never,
        },
      },
      onSdkMcpServerUsed: onUsed,
      onSdkMcpServerReleased: onReleased,
    });

    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'Say hello' }] as never,
      }),
    ).rejects.toThrow('failed to start second server');

    expect(startedServer._start).toHaveBeenCalledTimes(1);
    expect(failingServer._start).toHaveBeenCalledTimes(1);
    expect(onUsed).toHaveBeenCalledTimes(1);
    expect(onUsed).toHaveBeenCalledWith(startedServer, 'request');
    expect(onReleased).toHaveBeenCalledTimes(1);
    expect(onReleased).toHaveBeenCalledWith(startedServer);
    expect(client.threadStartCalls).toHaveLength(0);
  });

  it('keeps provider-scoped SDK MCP servers running in persistent mode', async () => {
    const client = new FakeClient();
    const sdkServer = {
      [SDK_MCP_SERVER_MARKER]: true as const,
      name: 'math-tools',
      tools: [],
      _start: vi.fn(async () => ({ transport: 'http', url: 'http://127.0.0.1:43210' })),
      _stop: vi.fn(async () => undefined),
    };
    const onUsed = vi.fn();
    const onReleased = vi.fn();

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        threadMode: 'persistent',
        mcpServers: {
          math: sdkServer as never,
        },
      },
      onSdkMcpServerUsed: onUsed,
      onSdkMcpServerReleased: onReleased,
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'Say hello' }] as never,
    });

    expect(sdkServer._start).toHaveBeenCalledTimes(1);
    expect(onUsed).toHaveBeenCalledWith(sdkServer, 'provider');
    expect(onReleased).not.toHaveBeenCalled();
  });

  it('warns when includeRawChunks is requested while resuming a persistent thread without raw-event negotiation', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent', includeRawChunks: false },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Second' }] as never,
      includeRawChunks: true,
    });

    expect(
      result.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('includeRawChunks was requested while resuming an existing'),
      ),
    ).toBe(true);
  });

  it('preserves raw-event negotiation when explicitly resuming the known persistent thread', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: { threadMode: 'persistent', includeRawChunks: true },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'First' }] as never,
    });

    const explicitResume = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Second' }] as never,
      providerOptions: { 'codex-app-server': { threadId: 'thr_new' } },
    });

    const continuedPersistent = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Third' }] as never,
    });

    expect(
      explicitResume.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('includeRawChunks was requested while resuming an existing'),
      ),
    ).toBe(false);
    expect(
      continuedPersistent.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('includeRawChunks was requested while resuming an existing'),
      ),
    ).toBe(false);
  });

  it('does not warn when stateless thread resume uses known raw-event negotiation', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const first = await model.doGenerate({
      prompt: [{ role: 'user', content: 'First raw stateless turn' }] as never,
      includeRawChunks: true,
    });
    const threadId = (first.providerMetadata?.['codex-app-server'] as { threadId?: string })
      ?.threadId;

    const resumed = await model.doGenerate({
      prompt: [
        { role: 'user', content: 'Older stateless turn' },
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: 'Second raw stateless turn' },
      ] as never,
      includeRawChunks: true,
      providerOptions: { 'codex-app-server': { threadId } },
    });

    expect(client.threadResumeCalls).toHaveLength(1);
    expect((client.threadResumeCalls[0] as { threadId?: string }).threadId).toBe(threadId);
    expect(
      resumed.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('includeRawChunks was requested while resuming an existing'),
      ),
    ).toBe(false);
  });

  it('warns when raw chunks are requested while resuming an unknown external thread', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Resume unknown raw thread' }] as never,
      includeRawChunks: true,
      providerOptions: { 'codex-app-server': { threadId: 'thr_external_raw' } },
    });

    expect(
      result.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('includeRawChunks was requested while resuming an existing'),
      ),
    ).toBe(true);
  });

  it('warns when a stateless thread without raw-event negotiation resumes with raw chunks', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const first = await model.doGenerate({
      prompt: [{ role: 'user', content: 'First non-raw stateless turn' }] as never,
    });
    const threadId = (first.providerMetadata?.['codex-app-server'] as { threadId?: string })
      ?.threadId;

    const resumed = await model.doGenerate({
      prompt: [{ role: 'user', content: 'Second raw stateless turn' }] as never,
      includeRawChunks: true,
      providerOptions: { 'codex-app-server': { threadId } },
    });

    expect(
      resumed.warnings.some(
        (warning) =>
          warning.type === 'other' &&
          warning.message.includes('includeRawChunks was requested while resuming an existing'),
      ),
    ).toBe(true);
  });

  it('invokes onSessionCreated and supports injectMessage()', async () => {
    const client = new FakeClient();
    let session:
      | {
          threadId: string;
          injectMessage: (content: string) => Promise<void>;
        }
      | undefined;

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        onSessionCreated: (created) => {
          session = created as typeof session;
        },
      },
    });

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'start' }] as never,
    });

    expect(session?.threadId).toBe('thr_new');
    await session?.injectMessage('follow-up');

    const followUpCall = client.turnStartCalls.find((call) =>
      (call as TurnStartParams).input.some(
        (item) =>
          typeof item === 'object' &&
          item !== null &&
          (item as { type?: unknown }).type === 'text' &&
          (item as { text?: unknown }).text === 'follow-up',
      ),
    );
    expect(followUpCall).toBeDefined();
  });

  it('retries persistent session creation after callback failure and cleans temp images', async () => {
    const client = new FakeClient();
    let onSessionCreatedCalls = 0;
    const cleanupSpy = vi.spyOn(imageUtils, 'cleanupTempImages');

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
      settings: {
        threadMode: 'persistent',
        onSessionCreated: async () => {
          onSessionCreatedCalls += 1;
          if (onSessionCreatedCalls === 1) {
            throw new Error('session setup failed');
          }
        },
      },
    });

    await expect(
      model.doGenerate({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe image' },
              { type: 'image', image: 'data:image/png;base64,iVBORw0KGgo=' },
            ],
          },
        ] as never,
      }),
    ).rejects.toThrow('session setup failed');

    expect(cleanupSpy).toHaveBeenCalled();
    const firstCleanupArg = cleanupSpy.mock.calls[0]?.[0] as unknown[] | undefined;
    expect(Array.isArray(firstCleanupArg)).toBe(true);
    expect(firstCleanupArg?.length ?? 0).toBeGreaterThan(0);

    await model.doGenerate({
      prompt: [{ role: 'user', content: 'retry setup' }] as never,
    });
    expect(onSessionCreatedCalls).toBe(2);

    cleanupSpy.mockRestore();
  });

  it('sends remote image URLs directly as image inputs', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });

    await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe remote image' },
            { type: 'image', image: 'https://example.com/cat.png' },
          ],
        },
      ] as never,
    });

    const turnStart = client.turnStartCalls[0] as TurnStartParams;
    expect(turnStart.input.some((item) => item.type === 'image')).toBe(true);
    expect(turnStart.input.some((item) => item.type === 'localImage')).toBe(false);
  });

  it('passes sanitized output schema in doStream turn/start', async () => {
    const client = new FakeClient();
    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'schema stream' }] as never,
      responseFormat: {
        type: 'json',
        schema: {
          type: 'object',
          title: 'remove me',
          properties: { url: { type: 'string', format: 'uri' } },
        },
      } as never,
    });

    for await (const _ of stream as AsyncIterable<unknown>) {
      // drain stream
    }

    const params = client.turnStartCalls[0] as TurnStartParams & {
      outputSchema?: unknown;
    };
    expect(params.outputSchema).toEqual({
      type: 'object',
      properties: { url: { type: 'string' } },
    });
  });

  it('doGenerate abort sends turn/interrupt and rejects with abort reason', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (_params) => ({ turn: { id: 'turn_abort' } });
    client.turnInterruptImpl = async ({ threadId, turnId }) => {
      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId,
          turn: { id: turnId, items: [], status: 'interrupted', error: null },
        });
      }, 5);
      return {};
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const ac = new AbortController();
    const reason = new Error('manual abort');
    const promise = model.doGenerate({
      prompt: [{ role: 'user', content: 'abort me' }] as never,
      abortSignal: ac.signal,
    });
    setTimeout(() => ac.abort(reason), 0);

    await expect(promise).rejects.toBe(reason);
    expect(client.turnInterruptCalls).toHaveLength(1);
  });

  it('doGenerate with pre-aborted signal rejects before turn/start', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async () => ({ turn: { id: 'turn_should_not_start' } });

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const ac = new AbortController();
    const reason = new Error('already aborted');
    ac.abort(reason);

    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'abort immediately' }] as never,
        abortSignal: ac.signal,
      }),
    ).rejects.toBe(reason);

    expect(client.turnStartCalls).toHaveLength(0);
    expect(client.turnInterruptCalls).toHaveLength(0);
  });

  it('doStream abort before turn id interrupts once turn id is available', async () => {
    const client = new FakeClient();
    let resolveTurnStart: ((value: { turn: { id: string } }) => void) | undefined;
    client.turnStartImpl = async () =>
      await new Promise<{ turn: { id: string } }>((resolve) => {
        resolveTurnStart = resolve;
      });
    client.turnInterruptImpl = async ({ threadId, turnId }) => {
      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId,
          turn: { id: turnId, items: [], status: 'interrupted', error: null },
        });
      }, 5);
      return {};
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const ac = new AbortController();
    const reason = new Error('stream abort');
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'stream abort' }] as never,
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();
    await reader.read(); // stream-start
    await reader.read(); // response-metadata

    ac.abort(reason);
    resolveTurnStart?.({ turn: { id: 'turn_late' } });

    await expect(reader.read()).rejects.toBe(reason);
    expect(client.turnInterruptCalls).toHaveLength(1);
  });

  it('doStream cancellation interrupts active turn and does not throw', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async (params) => {
      setTimeout(() => {
        client.emit('notification', 'item/agentMessage/delta', {
          threadId: params.threadId,
          turnId: 'turn_cancel_1',
          itemId: 'item_cancel_1',
          delta: 'in-flight',
        });
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_cancel_1', items: [], status: 'interrupted', error: null },
        });
      }, 10);
      return { turn: { id: 'turn_cancel_1' } };
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'cancel me' }] as never,
    });

    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    await expect(reader.cancel('user canceled')).resolves.toBeUndefined();
    await flush();

    expect(client.turnInterruptCalls).toHaveLength(1);
  });

  it('doStream cancellation before turn id interrupts once turn id is available', async () => {
    const client = new FakeClient();
    let resolveTurnStart: ((value: { turn: { id: string } }) => void) | undefined;
    client.turnStartImpl = async () =>
      await new Promise<{ turn: { id: string } }>((resolve) => {
        resolveTurnStart = resolve;
      });
    client.turnInterruptImpl = async ({ threadId, turnId }) => {
      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId,
          turn: { id: turnId, items: [], status: 'interrupted', error: null },
        });
      }, 5);
      return {};
    };

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'cancel before turn id' }] as never,
    });

    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    const cancelPromise = reader.cancel('cancel now');
    resolveTurnStart?.({ turn: { id: 'turn_cancel_late' } });
    await cancelPromise;
    await flush();

    expect(client.turnInterruptCalls).toHaveLength(1);
  });

  it('doStream cancellation before turn id cleans up request context immediately', async () => {
    const client = new FakeClient();
    client.turnStartImpl = async () =>
      await new Promise<{ turn: { id: string } }>(() => {
        // Intentionally never resolves to simulate a stuck turn/start request.
      });

    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'cancel pending turn start' }] as never,
    });

    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    await expect(reader.cancel('cancel now')).resolves.toBeUndefined();
    await flush();

    expect(client.clearRequestContextCalls).toHaveLength(1);
    expect(client.turnInterruptCalls).toHaveLength(0);
  });

  it('serializes concurrent stateful turns through withThreadLock', async () => {
    const client = new FakeClient();
    let lockChain = Promise.resolve();
    client.withThreadLockImpl = async (_threadId, fn) => {
      const run = lockChain.then(fn);
      lockChain = run.then(
        () => undefined,
        () => undefined,
      );
      return await run;
    };

    let activeTurnStarts = 0;
    let maxActiveTurnStarts = 0;
    let counter = 0;
    client.turnStartImpl = async (params) => {
      counter += 1;
      const turnId = `turn_lock_${counter}`;
      activeTurnStarts += 1;
      maxActiveTurnStarts = Math.max(maxActiveTurnStarts, activeTurnStarts);

      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: turnId, items: [], status: 'completed', error: null },
        });
      }, 5);

      await new Promise((resolve) => setTimeout(resolve, 15));
      activeTurnStarts -= 1;
      return { turn: { id: turnId } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    await Promise.all([
      model.doGenerate({
        prompt: [{ role: 'user', content: 'A' }] as never,
        providerOptions: { 'codex-app-server': { threadId: 'thr_lock' } },
      }),
      model.doGenerate({
        prompt: [{ role: 'user', content: 'B' }] as never,
        providerOptions: { 'codex-app-server': { threadId: 'thr_lock' } },
      }),
    ]);

    expect(client.withThreadLockCalls).toEqual(['thr_lock', 'thr_lock']);
    expect(maxActiveTurnStarts).toBe(1);
  });

  it('cleans up temp image files after completion', async () => {
    const client = new FakeClient();
    let capturedImagePath: string | undefined;
    client.turnStartImpl = async (params) => {
      const localImage = params.input.find(
        (item): item is { type: 'localImage'; path: string } =>
          typeof item === 'object' &&
          item !== null &&
          (item as { type?: unknown }).type === 'localImage' &&
          typeof (item as { path?: unknown }).path === 'string',
      );
      capturedImagePath = localImage?.path;

      setTimeout(() => {
        client.emit('notification', 'turn/completed', {
          threadId: params.threadId,
          turn: { id: 'turn_img_1', items: [], status: 'completed', error: null },
        });
      }, 5);
      return { turn: { id: 'turn_img_1' } };
    };

    const model = new AppServerLanguageModel({ id: 'gpt-5.3-codex', client: client as never });
    await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe image' },
            { type: 'image', image: 'data:image/png;base64,iVBORw0KGgo=' },
          ],
        },
      ] as never,
    });

    expect(capturedImagePath).toBeDefined();
    expect(existsSync(capturedImagePath!)).toBe(false);
  });

  it('throws clear stale-thread error when stateful thread resume fails', async () => {
    const client = new FakeClient();
    client.threadResumeError = new Error('thread not found');
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: 'hello' }] as never,
        providerOptions: { 'codex-app-server': { threadId: 'thr_stale' } },
      }),
    ).rejects.toThrow(
      "Thread 'thr_stale' not found after server restart. Create a new thread by omitting threadId.",
    );
  });

  it('throws clear stale-thread error when stateful turn start fails', async () => {
    const client = new FakeClient();
    client.turnStartError = new Error('thread not found');
    const model = new AppServerLanguageModel({
      id: 'gpt-5.3-codex',
      client: client as never,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'hello' }] as never,
      providerOptions: { 'codex-app-server': { threadId: 'thr_stale' } },
    });

    const reader = stream.getReader();
    await reader.read(); // stream-start
    await reader.read(); // response-metadata
    await expect(reader.read()).rejects.toThrow(
      "Thread 'thr_stale' not found after server restart. Create a new thread by omitting threadId.",
    );
  });
});
