import { z } from 'zod';
import type { CodexAppServerSettings, CodexExecSettings } from './types.js';
import { isValidConfigOverrideKey, isValidMcpServerName } from './config-key-utils.js';
import { IGNORED_SETTING_WARNINGS, isDeprecatedApprovalPolicyAlias } from './shared-utils.js';
import { CODEX_REASONING_EFFORTS } from './types-shared.js';

const loggerFunctionSchema = z.object({
  debug: z.any().refine((val) => typeof val === 'function', {
    message: 'debug must be a function',
  }),
  info: z.any().refine((val) => typeof val === 'function', {
    message: 'info must be a function',
  }),
  warn: z.any().refine((val) => typeof val === 'function', {
    message: 'warn must be a function',
  }),
  error: z.any().refine((val) => typeof val === 'function', {
    message: 'error must be a function',
  }),
});

const mcpServerBaseSchema = z.object({
  enabled: z.boolean().optional(),
  startupTimeoutSec: z.number().int().positive().optional(),
  toolTimeoutSec: z.number().int().positive().optional(),
  enabledTools: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
});

const mcpServerStdioSchema = mcpServerBaseSchema.extend({
  transport: z.literal('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
});

const mcpServerHttpSchema = mcpServerBaseSchema.extend({
  transport: z.literal('http'),
  url: z.string().min(1),
  bearerToken: z.string().optional(),
  bearerTokenEnvVar: z.string().optional(),
  httpHeaders: z.record(z.string(), z.string()).optional(),
  envHttpHeaders: z.record(z.string(), z.string()).optional(),
});

const mcpServerSchema = z.discriminatedUnion('transport', [
  mcpServerStdioSchema,
  mcpServerHttpSchema,
]);

const mcpServerNameSchema = z
  .string()
  .min(1)
  .refine((value) => isValidMcpServerName(value), {
    message: 'MCP server names must match /^[A-Za-z0-9_-]+$/.',
  });

export const mcpServersSchema = z.record(mcpServerNameSchema, mcpServerSchema);

const sdkMcpServerSchema = z
  .object({
    name: mcpServerNameSchema,
    _start: z.any().refine((val) => typeof val === 'function', {
      message: '_start must be a function',
    }),
    _stop: z.any().refine((val) => typeof val === 'function', {
      message: '_stop must be a function',
    }),
  })
  .passthrough();

export const appServerMcpServersSchema = z.record(
  mcpServerNameSchema,
  z.union([mcpServerSchema, sdkMcpServerSchema]),
);

const configOverrideKeySchema = z
  .string()
  .min(1)
  .refine((value) => isValidConfigOverrideKey(value), {
    message: 'configOverrides keys must match /^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*$/.',
  });

/**
 * Reasoning effort levels accepted by both providers (`reasoningEffort` in
 * exec mode, `effort` in app-server mode). Codex decides per model which
 * levels are valid; unsupported values are rejected by the CLI/API.
 */
export const reasoningEffortSchema = z.enum(CODEX_REASONING_EFFORTS);

/**
 * Service tier ("fast mode") accepted by both providers (`serviceTier`).
 * Known values are listed in `CODEX_SERVICE_TIERS`, but tiers are
 * catalog-driven (any tier advertised by the active model is valid), so any
 * non-empty string is accepted; Codex warns and omits a tier the model does
 * not advertise instead of failing.
 */
export const serviceTierSchema = z.string().min(1);

const configOverridesSchema = z
  .record(
    configOverrideKeySchema,
    z.union([z.string(), z.number(), z.boolean(), z.object({}).passthrough(), z.array(z.any())]),
  )
  .optional();

export const sharedSettingsSchema = z
  .object({
    cwd: z.string().optional(),
    approvalMode: z.enum(['untrusted', 'on-failure', 'on-request', 'never']).optional(),
    sandboxMode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
    env: z.record(z.string(), z.string()).optional(),
    verbose: z.boolean().optional(),
    logger: z.union([z.literal(false), loggerFunctionSchema]).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    reasoningSummary: z.enum(['auto', 'detailed']).optional(),
    reasoningSummaryFormat: z.enum(['none', 'experimental']).optional(),
    modelVerbosity: z.enum(['low', 'medium', 'high']).optional(),
    serviceTier: serviceTierSchema.optional(),
    mcpServers: mcpServersSchema.optional(),
    rmcpClient: z.boolean().optional(),
    configOverrides: configOverridesSchema,
  })
  .strict();

export const execSettingsSchema = sharedSettingsSchema
  .extend({
    codexPath: z.string().optional(),
    addDirs: z.array(z.string().min(1)).optional(),
    fullAuto: z.boolean().optional(),
    dangerouslyBypassApprovalsAndSandbox: z.boolean().optional(),
    skipGitRepoCheck: z.boolean().optional(),
    color: z.enum(['always', 'never', 'auto']).optional(),
    allowNpx: z.boolean().optional(),
    outputLastMessageFile: z.string().optional(),
    profile: z.string().optional(),
    oss: z.boolean().optional(),
    webSearch: z.boolean().optional(),
  })
  .strict();

// Deprecated legacy form (Codex CLI ~0.105); translated to `granular` by the
// app-server model with inverted flags. Kept strict so typos are still caught.
const approvalRejectSchema = z.object({
  reject: z.object({
    sandbox_approval: z.boolean(),
    rules: z.boolean(),
    mcp_elicitations: z.boolean(),
  }),
});

// Current protocol form (`AskForApproval::Granular`, codex app-server v2).
const approvalGranularSchema = z.object({
  granular: z.object({
    sandbox_approval: z.boolean(),
    rules: z.boolean(),
    mcp_elicitations: z.boolean(),
    skill_approval: z.boolean().optional(),
    request_permissions: z.boolean().optional(),
  }),
});

const appServerApprovalPolicySchema = z.union([
  z.enum(['untrusted', 'on-failure', 'on-request', 'never']),
  approvalGranularSchema,
  approvalRejectSchema,
]);

const sandboxPolicySchema = z.union([
  z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  z
    .object({
      type: z.string(),
    })
    .passthrough(),
]);

const serverRequestsSchema = z
  .object({
    onCommandExecutionApproval: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onCommandExecutionApproval must be a function',
      })
      .optional(),
    onFileChangeApproval: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onFileChangeApproval must be a function',
      })
      .optional(),
    onSkillApproval: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onSkillApproval must be a function',
      })
      .optional(),
    onMcpElicitation: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onMcpElicitation must be a function',
      })
      .optional(),
    onToolRequestUserInput: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onToolRequestUserInput must be a function',
      })
      .optional(),
    onDynamicToolCall: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onDynamicToolCall must be a function',
      })
      .optional(),
    onAuthRefresh: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onAuthRefresh must be a function',
      })
      .optional(),
    onUnhandled: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onUnhandled must be a function',
      })
      .optional(),
  })
  .strict()
  .optional();

export const appServerSettingsSchema = z
  .object({
    codexPath: z.string().optional(),
    cwd: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    verbose: z.boolean().optional(),
    logger: z.union([z.literal(false), loggerFunctionSchema]).optional(),

    personality: z.enum(['none', 'friendly', 'pragmatic']).optional(),
    effort: reasoningEffortSchema.optional(),
    summary: z.enum(['auto', 'concise', 'detailed', 'none']).optional(),
    serviceTier: serviceTierSchema.optional(),
    approvalPolicy: appServerApprovalPolicySchema.optional(),
    approvalsReviewer: z.enum(['user', 'auto_review']).optional(),
    sandboxPolicy: sandboxPolicySchema.optional(),
    baseInstructions: z.string().optional(),
    developerInstructions: z.string().optional(),

    mcpServers: appServerMcpServersSchema.optional(),
    rmcpClient: z.boolean().optional(),
    configOverrides: configOverridesSchema,

    autoApprove: z.boolean().optional(),
    persistExtendedHistory: z.boolean().optional(),
    connectionTimeoutMs: z.number().int().positive().optional(),
    requestTimeoutMs: z.number().int().positive().optional(),
    idleTimeoutMs: z.number().int().positive().optional(),
    minCodexVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+(-[A-Za-z0-9.-]+)?$/, 'minCodexVersion must be a semver string')
      .optional(),
    threadMode: z.enum(['stateless', 'persistent']).optional(),
    resume: z.string().optional(),
    includeRawChunks: z.boolean().optional(),

    serverRequests: serverRequestsSchema,
    onSessionCreated: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onSessionCreated must be a function',
      })
      .optional(),
  })
  .strict();

export const appServerProviderOptionsSchema = z
  .object({
    threadId: z.string().optional(),
    resume: z.string().optional(),
    threadMode: z.enum(['stateless', 'persistent']).optional(),
    includeRawChunks: z.boolean().optional(),

    personality: z.enum(['none', 'friendly', 'pragmatic']).optional(),
    effort: reasoningEffortSchema.optional(),
    summary: z.enum(['auto', 'concise', 'detailed', 'none']).optional(),
    serviceTier: serviceTierSchema.optional(),
    approvalPolicy: appServerApprovalPolicySchema.optional(),
    sandboxPolicy: sandboxPolicySchema.optional(),
    baseInstructions: z.string().optional(),
    developerInstructions: z.string().optional(),

    mcpServers: appServerMcpServersSchema.optional(),
    rmcpClient: z.boolean().optional(),
    configOverrides: configOverridesSchema,

    autoApprove: z.boolean().optional(),
    persistExtendedHistory: z.boolean().optional(),
    serverRequests: serverRequestsSchema,
    onSessionCreated: z
      .any()
      .refine((val) => val === undefined || typeof val === 'function', {
        message: 'onSessionCreated must be a function',
      })
      .optional(),
  })
  .strict();

function parseValidationIssues(error: unknown): string[] {
  type ZodIssueLike = { path?: (string | number)[]; message?: string };

  let issues: ZodIssueLike[] = [];
  if (error && typeof error === 'object') {
    const v4 = (error as { issues?: unknown }).issues;
    const v3 = (error as { errors?: unknown }).errors;
    if (Array.isArray(v4)) issues = v4 as ZodIssueLike[];
    else if (Array.isArray(v3)) issues = v3 as ZodIssueLike[];
  }

  return issues.map((i) => {
    const path = Array.isArray(i?.path) ? i.path.join('.') : '';
    const message = i?.message || 'Invalid value';
    return `${path ? path + ': ' : ''}${message}`;
  });
}

function makeValidationResult(
  parsed: ReturnType<typeof execSettingsSchema.safeParse>,
  warnings: string[],
): {
  valid: boolean;
  warnings: string[];
  errors: string[];
} {
  if (!parsed.success) {
    return {
      valid: false,
      warnings,
      errors: parseValidationIssues(parsed.error),
    };
  }

  return { valid: true, warnings, errors: [] };
}

export function validateExecSettings(settings: unknown): {
  valid: boolean;
  warnings: string[];
  errors: string[];
} {
  const warnings: string[] = [];
  const parsed = execSettingsSchema.safeParse(settings);
  if (!parsed.success) return makeValidationResult(parsed, warnings);

  const s = parsed.data as CodexExecSettings;
  if (s.fullAuto && s.dangerouslyBypassApprovalsAndSandbox) {
    warnings.push(
      'Both fullAuto and dangerouslyBypassApprovalsAndSandbox specified; fullAuto takes precedence.',
    );
  }
  if (s.fullAuto && s.sandboxMode !== undefined && s.sandboxMode !== 'workspace-write') {
    warnings.push(
      `fullAuto is deprecated (Codex CLI 0.147 removed --full-auto); its sandbox mapping is ignored because sandboxMode '${s.sandboxMode}' is set explicitly (its approvalMode 'never' default and its precedence over dangerouslyBypassApprovalsAndSandbox still apply).`,
    );
  } else if (s.fullAuto) {
    warnings.push(
      "fullAuto is deprecated (Codex CLI 0.147 removed --full-auto); it now defaults sandboxMode to 'workspace-write' and approvalMode to 'never' unless those are set explicitly.",
    );
  }
  if (isDeprecatedApprovalPolicyAlias(s.approvalMode)) {
    warnings.push(
      `approvalMode '${s.approvalMode}' is deprecated (retired by Codex CLI 0.143); it is sent as 'on-request'.`,
    );
  }
  if (s.reasoningSummaryFormat !== undefined) {
    warnings.push(IGNORED_SETTING_WARNINGS.reasoningSummaryFormat);
  }
  if (s.rmcpClient !== undefined) {
    warnings.push(IGNORED_SETTING_WARNINGS.rmcpClient);
  }

  return { valid: true, warnings, errors: [] };
}

export function validateAppServerSettings(settings: unknown): {
  valid: boolean;
  warnings: string[];
  errors: string[];
} {
  const warnings: string[] = [];
  const parsed = appServerSettingsSchema.safeParse(settings);
  if (!parsed.success) {
    return {
      valid: false,
      warnings,
      errors: parseValidationIssues(parsed.error),
    };
  }

  const s = parsed.data as CodexAppServerSettings;
  if (s.autoApprove && s.approvalPolicy !== undefined) {
    warnings.push('autoApprove overrides approvalPolicy for server-initiated approval requests.');
  }
  if (isDeprecatedApprovalPolicyAlias(s.approvalPolicy)) {
    warnings.push(
      `approvalPolicy '${s.approvalPolicy}' is deprecated (retired by Codex CLI 0.143 and rejected by app-server >= 0.144); it is sent as 'on-request'.`,
    );
  } else if (
    typeof s.approvalPolicy === 'object' &&
    s.approvalPolicy !== null &&
    'reject' in s.approvalPolicy
  ) {
    warnings.push(
      'approvalPolicy { reject } is deprecated (removed from the Codex app-server protocol); it is translated to the equivalent { granular } policy.',
    );
  }
  if (s.rmcpClient !== undefined) {
    warnings.push(IGNORED_SETTING_WARNINGS.rmcpClient);
  }
  if (s.threadMode === 'persistent' && s.resume) {
    warnings.push(
      'threadMode=persistent ignores resume when an explicit thread is already active.',
    );
  }

  return { valid: true, warnings, errors: [] };
}

// Backward-compatible alias
export const validateSettings = validateExecSettings;

export function validateModelId(modelId: string): string | undefined {
  if (!modelId || modelId.trim() === '') return 'Model ID cannot be empty';
  return undefined;
}
