import { describe, it, expect } from 'vitest';
import {
  appServerProviderOptionsSchema,
  serviceTierSchema,
  validateAppServerSettings,
  validateSettings,
} from '../validation.js';
import { CODEX_REASONING_EFFORTS, CODEX_SERVICE_TIERS } from '../types-shared.js';

describe('validateSettings', () => {
  it('accepts minimal settings', () => {
    const res = validateSettings({});
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('warns when both autonomy flags are set', () => {
    const res = validateSettings({ fullAuto: true, dangerouslyBypassApprovalsAndSandbox: true });
    expect(res.valid).toBe(true);
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  it('warns that fullAuto is deprecated and defaults to workspace-write + never', () => {
    const res = validateSettings({ fullAuto: true });
    expect(res.valid).toBe(true);
    expect(res.warnings.some((w) => /fullAuto is deprecated/.test(w))).toBe(true);
    expect(res.warnings.some((w) => /workspace-write/.test(w))).toBe(true);
    expect(res.warnings.some((w) => /approvalMode to 'never'/.test(w))).toBe(true);
  });

  it('warns that only the sandbox mapping is ignored when fullAuto meets an explicit sandboxMode', () => {
    const res = validateSettings({ fullAuto: true, sandboxMode: 'read-only' });
    expect(res.valid).toBe(true);
    const w = res.warnings.find((m) =>
      /sandbox mapping is ignored because sandboxMode 'read-only'/.test(m),
    );
    expect(w).toBeDefined();
    expect(w).toMatch(/approvalMode 'never' default/);
    expect(w).toMatch(/precedence over dangerouslyBypassApprovalsAndSandbox/);
  });

  it('accepts the deprecated approvalMode on-failure with a warning', () => {
    const res = validateSettings({ approvalMode: 'on-failure' });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
    expect(res.warnings.some((w) => /approvalMode 'on-failure' is deprecated/.test(w))).toBe(true);
  });

  it('does not warn for the current approvalMode values', () => {
    for (const approvalMode of ['untrusted', 'on-request', 'never'] as const) {
      const res = validateSettings({ approvalMode });
      expect(res.valid).toBe(true);
      expect(res.warnings.some((w) => /approvalMode/.test(w))).toBe(false);
    }
  });

  it('warns that reasoningSummaryFormat and rmcpClient are deprecated and ignored', () => {
    const exec = validateSettings({ reasoningSummaryFormat: 'none', rmcpClient: false });
    expect(exec.valid).toBe(true);
    expect(exec.warnings.some((w) => /reasoningSummaryFormat is deprecated/.test(w))).toBe(true);
    expect(exec.warnings.some((w) => /rmcpClient is deprecated/.test(w))).toBe(true);

    const appServer = validateAppServerSettings({ rmcpClient: true });
    expect(appServer.valid).toBe(true);
    expect(appServer.warnings.some((w) => /rmcpClient is deprecated/.test(w))).toBe(true);

    expect(validateSettings({}).warnings).toEqual([]);
    expect(validateAppServerSettings({}).warnings).toEqual([]);
  });

  it('rejects invalid reasoningSummary value "none"', () => {
    const res = validateSettings({ reasoningEffort: 'high', reasoningSummary: 'none' });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /reasoningSummary/i.test(e))).toBe(true);
  });

  it('rejects invalid reasoningSummary value "concise"', () => {
    const res = validateSettings({ reasoningEffort: 'high', reasoningSummary: 'concise' });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /reasoningSummary/i.test(e))).toBe(true);
  });

  it('accepts xhigh reasoningEffort for max models', () => {
    const res = validateSettings({ reasoningEffort: 'xhigh' });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('accepts none reasoningEffort (GPT-5.1+)', () => {
    const res = validateSettings({ reasoningEffort: 'none' });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('accepts max and ultra reasoningEffort (Codex >= 0.149)', () => {
    for (const reasoningEffort of ['max', 'ultra'] as const) {
      const res = validateSettings({ reasoningEffort });
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    }
  });

  it('accepts the persistent effort in both providers and per call (gpt-6.3-astra)', () => {
    expect(CODEX_REASONING_EFFORTS).toContain('persistent');
    expect(validateSettings({ reasoningEffort: 'persistent' }).errors).toEqual([]);
    expect(validateAppServerSettings({ effort: 'persistent' }).errors).toEqual([]);
    expect(appServerProviderOptionsSchema.safeParse({ effort: 'persistent' }).success).toBe(true);
  });

  it('rejects unknown reasoningEffort values', () => {
    const res = validateSettings({ reasoningEffort: 'extreme' });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /reasoningEffort/i.test(e))).toBe(true);
  });

  it('accepts max and ultra effort for app-server settings', () => {
    for (const effort of ['max', 'ultra'] as const) {
      const res = validateAppServerSettings({ effort });
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    }
    const invalid = validateAppServerSettings({ effort: 'extreme' });
    expect(invalid.valid).toBe(false);
  });

  it('accepts known and catalog-driven serviceTier values for exec settings', () => {
    for (const serviceTier of ['fast', 'ultrafast', 'default', 'priority', 'turbo']) {
      const res = validateSettings({ serviceTier });
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    }
    expect(CODEX_SERVICE_TIERS.every((tier) => serviceTierSchema.safeParse(tier).success)).toBe(
      true,
    );
  });

  it('rejects empty or non-string serviceTier for exec settings', () => {
    for (const serviceTier of ['', 1, null]) {
      const res = validateSettings({ serviceTier } as never);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => /serviceTier/i.test(e))).toBe(true);
    }
  });

  it('validates serviceTier for app-server settings and per-call options', () => {
    expect(validateAppServerSettings({ serviceTier: 'fast' }).valid).toBe(true);
    expect(validateAppServerSettings({ serviceTier: 'priority' }).valid).toBe(true);
    const invalid = validateAppServerSettings({ serviceTier: '' });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.some((e) => /serviceTier/i.test(e))).toBe(true);

    expect(appServerProviderOptionsSchema.safeParse({ serviceTier: 'ultrafast' }).success).toBe(
      true,
    );
    expect(appServerProviderOptionsSchema.safeParse({ serviceTier: '' }).success).toBe(false);
    expect(appServerProviderOptionsSchema.safeParse({ serviceTier: 1 }).success).toBe(false);
  });

  it('accepts approvalsReviewer as an app-server setting only', () => {
    for (const approvalsReviewer of ['user', 'auto_review']) {
      expect(validateAppServerSettings({ approvalsReviewer }).valid).toBe(true);
      // Codex would keep a per-call reviewer for the thread's later turns.
      expect(appServerProviderOptionsSchema.safeParse({ approvalsReviewer }).success).toBe(false);
    }
    const invalid = validateAppServerSettings({ approvalsReviewer: 'nobody' });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.some((e) => /approvalsReviewer/.test(e))).toBe(true);
  });

  it('accepts addDirs with valid paths', () => {
    const res = validateSettings({ addDirs: ['../shared', '/tmp/lib'] });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('rejects addDirs with empty strings', () => {
    const res = validateSettings({ addDirs: ['valid', ''] });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /addDirs/i.test(e))).toBe(true);
  });

  it('accepts outputLastMessageFile', () => {
    const res = validateSettings({ outputLastMessageFile: '/tmp/last.txt' });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('accepts app-server settings', () => {
    const res = validateAppServerSettings({
      codexPath: '/opt/homebrew/bin/codex',
      personality: 'pragmatic',
      minCodexVersion: '0.142.5',
      sandboxPolicy: 'workspace-write',
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('accepts the granular app-server approvalPolicy object', () => {
    const res = validateAppServerSettings({
      approvalPolicy: {
        granular: { sandbox_approval: true, rules: false, mcp_elicitations: true },
      },
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
    expect(res.warnings).toHaveLength(0);
  });

  it('rejects a granular approvalPolicy missing required flags', () => {
    const res = validateAppServerSettings({
      approvalPolicy: { granular: { sandbox_approval: true } },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /approvalPolicy/i.test(e))).toBe(true);
  });

  it('warns for the deprecated on-failure app-server approvalPolicy', () => {
    const res = validateAppServerSettings({ approvalPolicy: 'on-failure' });
    expect(res.valid).toBe(true);
    expect(res.warnings.some((w) => /approvalPolicy 'on-failure' is deprecated/.test(w))).toBe(
      true,
    );
  });

  it('warns for the deprecated reject app-server approvalPolicy', () => {
    const res = validateAppServerSettings({
      approvalPolicy: { reject: { sandbox_approval: true, rules: true, mcp_elicitations: false } },
    });
    expect(res.valid).toBe(true);
    expect(res.warnings.some((w) => /approvalPolicy \{ reject \} is deprecated/.test(w))).toBe(
      true,
    );
  });

  it('rejects invalid app-server minCodexVersion', () => {
    const res = validateAppServerSettings({
      minCodexVersion: 'bad-version',
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /minCodexVersion/i.test(e))).toBe(true);
  });

  it('accepts app-server serverRequests object', () => {
    const res = validateAppServerSettings({
      serverRequests: {
        onDynamicToolCall: async () => ({ contentItems: [], success: true }),
      },
      threadMode: 'persistent',
      requestTimeoutMs: 10_000,
      includeRawChunks: true,
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('accepts onMcpElicitation in app-server serverRequests', () => {
    const res = validateAppServerSettings({
      serverRequests: {
        onMcpElicitation: async () => ({ action: 'accept', content: {} }),
      },
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('rejects invalid app-server serverRequests values', () => {
    const res = validateAppServerSettings({
      serverRequests: {
        onDynamicToolCall: 'not-a-function',
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /onDynamicToolCall/i.test(e))).toBe(true);
  });

  it('rejects deprecated app-server aliases', () => {
    const res = validateAppServerSettings({
      approvalMode: 'on-failure' as never,
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /approvalMode/i.test(e))).toBe(true);
  });

  it('rejects invalid mcp server names', () => {
    const res = validateSettings({
      mcpServers: {
        'bad.name': {
          transport: 'stdio',
          command: 'node',
        },
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /mcpServers\.bad\.name/i.test(e))).toBe(true);
  });

  it('rejects mcp server names containing equals', () => {
    const res = validateSettings({
      mcpServers: {
        'a=b': {
          transport: 'stdio',
          command: 'node',
        },
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /mcpServers\.a=b/i.test(e))).toBe(true);
  });

  it('rejects mcp server names with surrounding whitespace', () => {
    const res = validateSettings({
      mcpServers: {
        ' local ': {
          transport: 'stdio',
          command: 'node',
        },
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /mcpServers\..*local/i.test(e))).toBe(true);
  });

  it('rejects invalid configOverrides keys', () => {
    const res = validateSettings({
      configOverrides: {
        'bad=key': 'value',
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /configOverrides\.bad=key/i.test(e))).toBe(true);
  });

  it('rejects configOverrides keys with empty path segments', () => {
    const res = validateSettings({
      configOverrides: {
        'x..y': 'value',
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /configOverrides\.x\.\.y/i.test(e))).toBe(true);
  });

  it('rejects configOverrides keys containing newlines', () => {
    const res = validateSettings({
      configOverrides: {
        'key\ninjection': 'value',
      },
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /configOverrides[\s\S]*injection/i.test(e))).toBe(true);
  });
});
