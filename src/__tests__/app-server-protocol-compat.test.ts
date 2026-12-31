import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  incomingNotificationSchemas,
  serverRequestSchema,
} from '../app-server/protocol/validators.js';
// Imported from the package entry point on purpose: consumers must be able to
// name these types from 'ai-sdk-provider-codex-cli', not just the internal module.
import type {
  CodexErrorInfo,
  ModelInfo,
  ModelServiceTier,
  ServiceTier,
  ThreadResumeParams,
  ThreadStartParams,
  ThreadStartResponse,
  TurnError,
  TurnStartParams,
} from '../index.js';

const fixturesRoot = join(process.cwd(), 'src', '__tests__', 'fixtures', 'app-server-protocol');

function loadJsonFixtures(dir: string): unknown[] {
  const folder = join(fixturesRoot, dir);
  return readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
}

function parseNotificationFixture(name: string): Record<string, unknown> {
  const fixture = JSON.parse(readFileSync(join(fixturesRoot, 'notifications', name), 'utf8')) as {
    method: string;
    params: Record<string, unknown>;
  };
  const schema = incomingNotificationSchemas[fixture.method];
  expect(schema, `missing schema for ${fixture.method}`).toBeDefined();
  const result = schema!.safeParse(fixture.params);
  expect(result.success, JSON.stringify(!result.success && result.error.issues)).toBe(true);
  return result.success ? (result.data as Record<string, unknown>) : {};
}

describe('app-server protocol validators', () => {
  it('parses notification fixtures', () => {
    const fixtures = loadJsonFixtures('notifications') as Array<{
      method: string;
      params: Record<string, unknown>;
    }>;

    for (const fixture of fixtures) {
      const schema = incomingNotificationSchemas[fixture.method];
      expect(schema, `missing schema for notification method ${fixture.method}`).toBeDefined();
      if (!schema) continue;
      const result = schema.safeParse(fixture.params);
      expect(result.success, `failed to parse ${fixture.method}`).toBe(true);
    }
  });

  it('parses server request fixtures', () => {
    const fixtures = loadJsonFixtures('server-requests');
    for (const fixture of fixtures) {
      const result = serverRequestSchema.safeParse(fixture);
      expect(result.success, `failed to parse server request ${JSON.stringify(fixture)}`).toBe(
        true,
      );
    }
  });

  it('allows unknown extra fields via passthrough', () => {
    const notification = {
      method: 'turn/completed',
      params: {
        threadId: 'thr_1',
        turn: {
          id: 'turn_1',
          items: [],
          status: 'completed',
          error: null,
          unknownFutureField: 'ok',
        },
        unknownOuterField: true,
      },
    };

    const schema = incomingNotificationSchemas[notification.method];
    expect(schema).toBeDefined();
    const parsedNotification = schema?.safeParse(notification.params);
    expect(parsedNotification).toBeDefined();
    expect(parsedNotification?.success).toBe(true);

    const request = {
      id: 999,
      method: 'account/chatgptAuthTokens/refresh',
      params: {
        reason: 'unauthorized',
        previousAccountId: 'acct_1',
        futureParam: 'supported',
      },
      futureRootField: 'supported',
    };

    expect(serverRequestSchema.safeParse(request).success).toBe(true);
  });

  it('tolerates unknown codexErrorInfo variants but rejects non-string/non-object payloads', () => {
    const schema = incomingNotificationSchemas['turn/completed'];
    expect(schema).toBeDefined();
    if (!schema) return;

    const turnWithErrorInfo = (codexErrorInfo: unknown) => ({
      threadId: 'thr_1',
      turn: {
        id: 'turn_1',
        items: [],
        status: 'failed',
        error: {
          message: 'boom',
          codexErrorInfo,
          additionalDetails: null,
        },
      },
    });

    // Unknown future variants must validate; dropping the notification would
    // hang the stream (turn/completed is the only completion signal).
    expect(schema.safeParse(turnWithErrorInfo({ unsupported: true })).success).toBe(true);
    expect(schema.safeParse(turnWithErrorInfo('futureErrorCode')).success).toBe(true);

    // Structurally invalid payloads are still rejected.
    expect(schema.safeParse(turnWithErrorInfo(42)).success).toBe(false);
    expect(schema.safeParse(turnWithErrorInfo(['other'])).success).toBe(false);
  });

  it('tolerates future turn status and missing nullable error details', () => {
    const schema = incomingNotificationSchemas['turn/completed'];
    expect(schema).toBeDefined();
    if (!schema) return;

    expect(
      schema.safeParse({
        threadId: 'thr_1',
        turn: {
          id: 'turn_1',
          items: [],
          status: 'futureStatus',
        },
      }).success,
    ).toBe(true);

    expect(
      schema.safeParse({
        threadId: 'thr_1',
        turn: {
          id: 'turn_1',
          items: [],
          status: 'failed',
          error: {
            message: 'future failure',
            codexErrorInfo: { futureError: { nested: true } },
          },
        },
      }).success,
    ).toBe(true);
  });

  it('tolerates unknown thread item types in turn/completed and item lifecycle notifications', () => {
    const turnCompletedSchema = incomingNotificationSchemas['turn/completed'];
    expect(turnCompletedSchema).toBeDefined();
    if (!turnCompletedSchema) return;

    const futureWidget = {
      type: 'futureWidget',
      id: 'item_future_1',
      widgetPayload: { nested: true },
    };

    const completed = turnCompletedSchema.safeParse({
      threadId: 'thr_1',
      turn: {
        id: 'turn_1',
        items: [futureWidget],
        status: 'completed',
        error: null,
      },
    });
    expect(completed.success, JSON.stringify(!completed.success && completed.error.issues)).toBe(
      true,
    );

    for (const method of ['item/started', 'item/completed']) {
      const schema = incomingNotificationSchemas[method];
      expect(schema, method).toBeDefined();
      const result = schema?.safeParse({
        threadId: 'thr_1',
        turnId: 'turn_1',
        item: futureWidget,
      });
      expect(result?.success, method).toBe(true);
    }

    // Items missing a string `type` are still rejected — routing requires it.
    const invalid = turnCompletedSchema.safeParse({
      threadId: 'thr_1',
      turn: {
        id: 'turn_1',
        items: [{ id: 'item_untyped', payload: 'x' }],
        status: 'completed',
        error: null,
      },
    });
    expect(invalid.success).toBe(false);
  });

  it('validates a failed turn combining a fabricated item type and errorInfo variant', () => {
    const schema = incomingNotificationSchemas['turn/completed'];
    expect(schema).toBeDefined();
    if (!schema) return;

    const result = schema.safeParse({
      threadId: 'thr_1',
      turn: {
        id: 'turn_1',
        items: [{ type: 'futureWidget', id: 'item_future_1' }],
        status: 'failed',
        error: {
          message: 'future failure',
          codexErrorInfo: { futureVariant: { detail: 'x' } },
          additionalDetails: null,
        },
      },
    });
    expect(result.success, JSON.stringify(!result.success && result.error.issues)).toBe(true);
  });
});

describe('codex 0.142.5 protocol shapes', () => {
  it('parses a turn/completed payload with 0.142.5 turn metadata and item variants', () => {
    const schema = incomingNotificationSchemas['turn/completed'];
    expect(schema).toBeDefined();
    if (!schema) return;

    const result = schema.safeParse({
      threadId: 'thr_1',
      turn: {
        id: 'turn_1',
        itemsView: 'full',
        status: 'completed',
        error: null,
        startedAt: 1783384428,
        completedAt: 1783384500,
        durationMs: 72000,
        items: [
          {
            type: 'userMessage',
            id: 'item_user_1',
            clientId: null,
            content: [
              { type: 'text', text: 'hi', text_elements: [] },
              { type: 'image', url: 'https://example.com/cat.png', detail: 'auto' },
              { type: 'localImage', path: '/tmp/dog.png', detail: 'high' },
            ],
          },
          {
            type: 'agentMessage',
            id: 'item_msg_1',
            text: 'Hello',
            phase: 'final_answer',
            memoryCitation: null,
          },
          {
            type: 'commandExecution',
            id: 'item_cmd_1',
            command: 'ls',
            cwd: '/tmp',
            processId: null,
            source: 'agent',
            status: 'completed',
            commandActions: [],
            aggregatedOutput: 'ok',
            exitCode: 0,
            durationMs: 12,
          },
          {
            type: 'mcpToolCall',
            id: 'item_mcp_1',
            server: 'everything',
            tool: 'echo',
            status: 'completed',
            arguments: { message: 'ping' },
            appContext: null,
            pluginId: null,
            result: { content: [] },
            error: null,
            durationMs: 20,
          },
          {
            type: 'dynamicToolCall',
            id: 'item_dyn_1',
            namespace: null,
            tool: 'search',
            arguments: { q: 'hello' },
            status: 'completed',
            contentItems: [],
            success: true,
            durationMs: 5,
          },
          { type: 'hookPrompt', id: 'item_hook_1', fragments: [] },
          {
            type: 'subAgentActivity',
            id: 'item_sub_1',
            kind: 'started',
            agentThreadId: 'thr_child',
            agentPath: 'explorer',
          },
          { type: 'sleep', id: 'item_sleep_1', durationMs: 1000 },
          {
            type: 'imageGeneration',
            id: 'item_img_1',
            status: 'completed',
            revisedPrompt: null,
            result: 'done',
            savedPath: '/tmp/out.png',
          },
          {
            type: 'collabAgentToolCall',
            id: 'item_collab_1',
            tool: 'spawnAgent',
            status: 'completed',
            senderThreadId: 'thr_1',
            receiverThreadIds: ['thr_child'],
            prompt: 'do work',
            model: 'gpt-5.5',
            reasoningEffort: 'high',
            agentsStates: {},
          },
        ],
      },
    });

    expect(result.success, JSON.stringify(!result.success && result.error.issues)).toBe(true);
  });

  it('parses 0.142.5 codexErrorInfo variants', () => {
    const schema = incomingNotificationSchemas['error'];
    expect(schema).toBeDefined();
    if (!schema) return;

    for (const codexErrorInfo of [
      'cyberPolicy',
      { activeTurnNotSteerable: { turnKind: 'review' } },
    ]) {
      const result = schema.safeParse({
        threadId: 'thr_1',
        turnId: 'turn_1',
        willRetry: false,
        error: { message: 'boom', codexErrorInfo, additionalDetails: null },
      });
      expect(result.success, JSON.stringify(codexErrorInfo)).toBe(true);
    }
  });

  it('parses item lifecycle and reasoning delta notifications with 0.142.5 fields', () => {
    const cases: Array<{ method: string; params: Record<string, unknown> }> = [
      {
        method: 'item/started',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          startedAtMs: 1783384428000,
          item: { type: 'plan', id: 'item_plan_1', text: 'plan' },
        },
      },
      {
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          completedAtMs: 1783384429000,
          item: {
            type: 'reasoning',
            id: 'item_reason_1',
            summary: ['s'],
            content: ['c'],
          },
        },
      },
      {
        method: 'item/reasoning/textDelta',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_reason_1',
          delta: 'thinking',
          contentIndex: 0,
        },
      },
      {
        method: 'item/reasoning/summaryTextDelta',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_reason_1',
          delta: 'summary',
          summaryIndex: 1,
        },
      },
    ];

    for (const { method, params } of cases) {
      const schema = incomingNotificationSchemas[method];
      expect(schema, `missing schema for ${method}`).toBeDefined();
      if (!schema) continue;
      const result = schema.safeParse(params);
      expect(result.success, method).toBe(true);
    }
  });

  it('parses 0.142.5 server requests', () => {
    const requests = [
      {
        id: 201,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_cmd_1',
          startedAtMs: 1783384428000,
          approvalId: null,
          environmentId: null,
          command: 'npm test',
          cwd: '/tmp/project',
          commandActions: [],
          availableDecisions: ['accept', 'decline'],
          proposedNetworkPolicyAmendments: null,
        },
      },
      {
        id: 202,
        method: 'item/fileChange/requestApproval',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_file_1',
          startedAtMs: 1783384428000,
          reason: null,
        },
      },
      {
        id: 203,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'item_tool_1',
          questions: [],
          autoResolutionMs: null,
        },
      },
      {
        id: 204,
        method: 'item/tool/call',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          callId: 'call_1',
          namespace: null,
          tool: 'search',
          arguments: { q: 'hello' },
        },
      },
      {
        id: 205,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'thr_1',
          turnId: null,
          serverName: 'everything',
          mode: 'openai/form',
          _meta: null,
          message: 'Fill the form',
          requestedSchema: { type: 'object', properties: {} },
        },
      },
    ];

    for (const request of requests) {
      const result = serverRequestSchema.safeParse(request);
      expect(result.success, request.method).toBe(true);
    }
  });
});

describe('codex 0.153.4 protocol shapes', () => {
  // Every fixture below was captured from a real `codex app-server` 0.153.4
  // turn on gpt-6-astra; only the cwd (/tmp/project) and the thread/turn/item
  // identifiers were replaced with synthetic values of the same shape.
  it('parses thread/started with the 0.153 thread metadata (model, reasoningEffort, cliVersion)', () => {
    const data = parseNotificationFixture('thread-started-codex-0153.json');
    const thread = data.thread as Record<string, unknown>;
    expect(thread.model).toBe('gpt-6-astra');
    expect(thread.reasoningEffort).toBe('xhigh');
    expect(thread.cliVersion).toBe('0.153.4');
    expect(thread.modelProvider).toBe('openai');
  });

  it('parses turn/started and turn/completed with itemsView/startedAt/durationMs', () => {
    const started = parseNotificationFixture('turn-started-codex-0153.json');
    expect((started.turn as Record<string, unknown>).status).toBe('inProgress');
    expect((started.turn as Record<string, unknown>).itemsView).toBe('notLoaded');

    const completed = parseNotificationFixture('turn-completed-codex-0153.json');
    const turn = completed.turn as Record<string, unknown>;
    expect(turn.status).toBe('completed');
    expect(turn.itemsView).toBe('summary');
    expect(typeof turn.durationMs).toBe('number');
    const items = turn.items as Array<Record<string, unknown>>;
    expect(items[0]?.type).toBe('agentMessage');
    expect(items[0]?.text).toBe('pong');
  });

  it('parses agentMessage items carrying delivery/questions and completedAtMs', () => {
    const data = parseNotificationFixture('item-completed-agent-message-codex-0153.json');
    const item = data.item as Record<string, unknown>;
    expect(item.type).toBe('agentMessage');
    expect(item.phase).toBe('final_answer');
    expect(item.delivery).toBeNull();
    expect(item.questions).toBeNull();
    expect(typeof data.completedAtMs).toBe('number');
  });

  it('parses userMessage items started by the server (clientId, text_elements)', () => {
    const data = parseNotificationFixture('item-started-user-message-codex-0153.json');
    const item = data.item as { type: string; content: Array<{ type: string }> };
    expect(item.type).toBe('userMessage');
    expect(item.content[0]?.type).toBe('text');
    expect(typeof data.startedAtMs).toBe('number');
  });

  it('parses thread/tokenUsage/updated including cacheWriteInputTokens', () => {
    const data = parseNotificationFixture('token-usage-updated-codex-0153.json');
    const usage = data.tokenUsage as { last: Record<string, number>; modelContextWindow: number };
    expect(usage.last.inputTokens).toBe(16539);
    expect(usage.last.cacheWriteInputTokens).toBe(0);
    expect(usage.last.reasoningOutputTokens).toBe(0);
    expect(usage.modelContextWindow).toBe(258400);
  });

  it('types the 0.153 error codes and forward-compat variants the validator accepts', () => {
    // Compile-time: every value the schema admits must be representable without
    // casts, and comparisons against the new codes must not be no-overlap errors.
    const known: CodexErrorInfo[] = [
      'rateLimitExceeded',
      'sessionBudgetExceeded',
      'misalignmentPolicyViolation',
      'cyberPolicy',
      { activeTurnNotSteerable: { turnKind: 'review' } },
      { httpConnectionFailed: { httpStatusCode: 429 } },
      'someFutureCode',
    ];
    // Compile-time: `in` guards on known object variants must keep narrowing
    // their payload (an open object catch-all in the union would make these
    // `unknown`, which is why the type has none).
    const narrow = (info: CodexErrorInfo): number | string | null | undefined => {
      if (typeof info === 'object' && 'httpConnectionFailed' in info) {
        return info.httpConnectionFailed.httpStatusCode;
      }
      if (typeof info === 'object' && 'activeTurnNotSteerable' in info) {
        return info.activeTurnNotSteerable.turnKind;
      }
      return undefined;
    };
    expect(narrow({ httpConnectionFailed: { httpStatusCode: 429 } })).toBe(429);
    expect(narrow({ activeTurnNotSteerable: { turnKind: 'review' } })).toBe('review');
    expect(narrow('rateLimitExceeded')).toBeUndefined();
    const schema = incomingNotificationSchemas['turn/completed'];
    expect(schema).toBeDefined();
    if (!schema) return;

    for (const codexErrorInfo of known) {
      const error: TurnError = { message: 'boom', codexErrorInfo, additionalDetails: null };
      const parsed = schema.safeParse({
        threadId: 'thr_1',
        turn: { id: 'turn_1', items: [], status: 'failed', error },
      });
      expect(parsed.success, JSON.stringify(codexErrorInfo)).toBe(true);
      if (parsed.success) {
        const data = parsed.data as { turn: { error: TurnError } };
        const roundTripped: CodexErrorInfo | null = data.turn.error.codexErrorInfo;
        expect(roundTripped).toEqual(codexErrorInfo);
        // Narrowing on a newly added literal compiles and behaves.
        if (roundTripped === 'rateLimitExceeded') expect(codexErrorInfo).toBe('rateLimitExceeded');
      }
    }
  });

  it('parses the 0.153 error codes without dropping the notification', () => {
    const schema = incomingNotificationSchemas['error'];
    expect(schema).toBeDefined();
    if (!schema) return;

    for (const codexErrorInfo of [
      'rateLimitExceeded',
      'sessionBudgetExceeded',
      'misalignmentPolicyViolation',
    ]) {
      const result = schema.safeParse({
        threadId: 'thr_1',
        turnId: 'turn_1',
        willRetry: false,
        error: {
          message: `failed with ${codexErrorInfo}`,
          codexErrorInfo,
          additionalDetails: null,
          misalignment: null,
        },
      });
      expect(result.success, codexErrorInfo).toBe(true);
    }
  });

  it('accepts the 0.153 approval policy variants on server request fixtures', () => {
    const result = serverRequestSchema.safeParse({
      id: 301,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thr_1',
        turnId: 'turn_1',
        itemId: 'item_cmd_1',
        environmentId: null,
        startedAtMs: 1788939107841,
        approvalId: null,
        reason: null,
        networkApprovalContext: null,
        command: 'npm test',
        cwd: '/tmp/project',
        commandActions: [],
        additionalPermissions: null,
        proposedExecpolicyAmendment: null,
        proposedNetworkPolicyAmendments: null,
        availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
      },
    });
    expect(result.success).toBe(true);
  });
});

describe('codex 0.180.0 protocol shapes', () => {
  // Captured from a real `codex app-server` 0.180.0 turn on gpt-6.2-sol; only the
  // cwd (/tmp/project) and the thread/turn/item identifiers were replaced.
  it('parses thread/started with environments and originator', () => {
    const data = parseNotificationFixture('thread-started-codex-0180.json');
    const thread = data.thread as Record<string, unknown>;
    expect(thread.cliVersion).toBe('0.180.0');
    expect(thread.model).toBe('gpt-6.2-sol');
    expect(thread.historyMode).toBe('paginated');
    expect(thread.originator).toBe('ai-sdk-provider-codex-cli');
  });

  it('parses agentMessage items with their own lifecycle timestamps', () => {
    const data = parseNotificationFixture('item-completed-agent-message-codex-0180.json');
    const item = data.item as Record<string, unknown>;
    expect(item).toMatchObject({ type: 'agentMessage', text: 'pong', phase: 'final_answer' });
    expect(item.moderation).toBeNull();
    expect(item.fileEnvironment).toBeNull();
    expect(typeof item.startedAtMs).toBe('number');
    expect(typeof item.completedAtMs).toBe('number');
    expect(data.contentTokenCount).toBe(2);
  });

  it('parses turn/completed with clientTurnId and rootTurnId', () => {
    const data = parseNotificationFixture('turn-completed-codex-0180.json');
    const turn = data.turn as Record<string, unknown>;
    expect(turn.status).toBe('completed');
    expect(turn.clientTurnId).toBeNull();
    expect(turn.rootTurnId).toBe(turn.id);
  });

  it('lists the error codes added since 0.156', () => {
    const codes = [
      'apiKeySpendLimitExceeded',
      'projectSpendLimitExceeded',
      'organizationSpendLimitExceeded',
      'gatewaySpendLimitExceeded',
      'flexUnavailable',
      'modelNotFound',
      'policyCapacityUnavailable',
      'inferenceHookDenied',
      'bioPolicy',
      'tooManyDenials',
    ] as const;
    // Compile-time: fails if a code is only covered by the `string & {}` member.
    const listed: Extract<CodexErrorInfo, (typeof codes)[number]>[] = [...codes];

    for (const codexErrorInfo of listed) {
      const result = incomingNotificationSchemas['error']!.safeParse({
        threadId: 'thr_1',
        turnId: 'turn_1',
        willRetry: false,
        error: { message: 'boom', codexErrorInfo, additionalDetails: null },
      });
      expect(result.success, codexErrorInfo).toBe(true);
    }
  });
});

describe('service tier protocol fields (codex >= 0.153)', () => {
  it('types serviceTier on thread/turn params, thread responses and model/list from the package entry point', () => {
    const threadStart: ThreadStartParams = {
      model: 'gpt-6-sol',
      serviceTier: 'fast',
      ephemeral: true,
    };
    const threadResume: ThreadResumeParams = { threadId: 'thr_1', serviceTier: null };
    const turnStart: TurnStartParams = {
      threadId: 'thr_1',
      input: [],
      serviceTier: 'default',
      serviceTierForTurn: null,
    };
    const response: ThreadStartResponse = {
      thread: { id: 'thr_1' },
      model: 'gpt-6-sol',
      modelProvider: 'openai',
      cwd: '/tmp',
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
      reasoningEffort: 'medium',
      serviceTier: 'priority',
    };
    const tier: ModelServiceTier = { id: 'priority', name: 'Fast', description: '1.5x speed' };
    const model: ModelInfo = {
      id: 'gpt-6-sol',
      serviceTiers: [tier],
      defaultServiceTier: 'priority',
    };
    const catalogTier: ServiceTier = 'turbo';

    expect(threadStart.serviceTier).toBe('fast');
    expect(threadResume.serviceTier).toBeNull();
    expect(turnStart.serviceTier).toBe('default');
    expect(turnStart.serviceTierForTurn).toBeNull();
    expect(response.serviceTier).toBe('priority');
    expect(model.serviceTiers?.[0]?.id).toBe('priority');
    expect(model.defaultServiceTier).toBe('priority');
    expect(catalogTier).toBe('turbo');
  });
});
