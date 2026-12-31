/**
 * Logger interface for custom logging.
 */
export interface Logger {
  debug: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

/**
 * Known Codex-capable model IDs with string fallback for forward compatibility.
 */
export type CodexModelId =
  | 'gpt-6.3-astra'
  | 'gpt-6.2-sol'
  | 'gpt-6.2-astra'
  | 'gpt-6.1-sol'
  | 'gpt-6.1-terra'
  | 'gpt-6-sol'
  | 'gpt-6-astra'
  | 'gpt-6-luna'
  | 'gpt-5.6-sol'
  | 'gpt-5.6-terra'
  | 'gpt-5.6-luna'
  | 'gpt-5.5'
  | 'gpt-5.3-codex-spark'
  | 'gpt-5.3-codex'
  | 'gpt-5.2-codex'
  | 'gpt-5.2-codex-max'
  | 'gpt-5.2-codex-mini'
  | 'gpt-5.1'
  | 'gpt-5.2'
  | (string & {});

/**
 * Approval policy for exec mode (`-c approval_policy=...`). Defaults to
 * `'never'`: `codex exec` is non-interactive, so nobody can answer a prompt.
 *
 * Codex CLI >= 0.174 honors the value (older CLIs forced `never` unless an
 * automatic approvals reviewer was configured). With `'on-request'`, Codex CLI
 * >= 0.180 hands the approval requests of eligible OpenAI `workspace-write`
 * sessions to an automatic reviewer, which can let a command run outside the
 * sandbox and uses extra tokens. Everywhere else, `codex exec` rejects them.
 *
 * `'on-failure'` is deprecated: Codex CLI 0.143 retired it (the core config
 * keeps it only as an alias of `'on-request'`), so the provider translates it
 * to `'on-request'` and warns.
 */
export type ApprovalMode = 'untrusted' | 'on-failure' | 'on-request' | 'never';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

// 'none' is the newer "no extra reasoning" level for GPT-5.1+.
// 'minimal' is retained as a backwards-compatible alias for older GPT-5 slugs.
// 'max' and 'ultra' were added by Codex CLI 0.149 (gpt-6-astra / gpt-5.6 families).
// 'persistent' keeps one turn working toward a time budget of up to 24 hours; so far
// only gpt-6.3-astra (Codex CLI >= 0.177) offers it.
// Which levels a model accepts is owned by Codex: inspect
// `supportedReasoningEfforts` from `listModels()` / `provider.listModels()`.
export type ReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'
  | 'persistent';

/**
 * Every reasoning effort level known to this provider, in ascending order.
 * Kept in compile-time sync with `ReasoningEffort`.
 */
export const CODEX_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const satisfies readonly ReasoningEffort[];

/**
 * Codex service tier ("fast mode"). Mirrors the `service_tier` config key and
 * the app-server `serviceTier` protocol field.
 *
 * - `'fast'`: Fast mode (Codex sends it as the catalog tier `priority`):
 *   faster responses at higher usage (2.5x of a ChatGPT plan's included
 *   limits; API-key users pay the API fast-mode rate).
 * - `'ultrafast'`: Ultrafast mode, only advertised by some models
 *   (GPT-6 Astra / GPT-6.1 Sol) and plans.
 * - `'default'`: explicit standard speed, e.g. to override a `service_tier`
 *   set in `~/.codex/config.toml` (as a model setting) or for a single call
 *   (as a per-call provider option).
 *
 * Tiers are catalog-driven, so any other id advertised by the active model is
 * accepted as-is (`listModels()` reports `serviceTiers` / `defaultServiceTier`
 * per model). Codex warns and omits a tier the model does not advertise
 * instead of failing. When undefined, nothing is sent and Codex falls back to
 * config.toml / the model's default tier.
 */
export type ServiceTier = 'fast' | 'ultrafast' | 'default' | (string & {});

/**
 * Service tiers known to this provider. Not exhaustive: see `ServiceTier`.
 */
export const CODEX_SERVICE_TIERS = [
  'fast',
  'ultrafast',
  'default',
] as const satisfies readonly ServiceTier[];

/**
 * Reasoning summary detail level for exec mode.
 */
export type ReasoningSummary = 'auto' | 'detailed';
export type ReasoningSummaryFormat = 'none' | 'experimental';
export type ModelVerbosity = 'low' | 'medium' | 'high';

export interface McpServerBase {
  enabled?: boolean;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  enabledTools?: string[];
  disabledTools?: string[];
}

export interface McpServerStdio extends McpServerBase {
  transport: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpServerHttp extends McpServerBase {
  transport: 'http';
  url: string;
  bearerToken?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
}

export type McpServerConfig = McpServerStdio | McpServerHttp;

export type CodexConfigOverrideValue = string | number | boolean | object;

export interface CodexSharedSettings {
  cwd?: string;
  approvalMode?: ApprovalMode;
  sandboxMode?: SandboxMode;
  env?: Record<string, string>;
  verbose?: boolean;
  logger?: Logger | false;
  reasoningEffort?: ReasoningEffort;
  reasoningSummary?: ReasoningSummary;
  /**
   * @deprecated Ignored: Codex has no `model_reasoning_summary_format` setting
   * anymore, and Codex CLI >= 0.175 rejects the key.
   */
  reasoningSummaryFormat?: ReasoningSummaryFormat;
  modelVerbosity?: ModelVerbosity;
  /** Codex service tier ("fast mode"); exec emits `-c service_tier=<tier>`. */
  serviceTier?: ServiceTier;
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * @deprecated Ignored: Codex always uses the RMCP client for HTTP MCP servers
   * and has no `features.rmcp_client` flag anymore.
   */
  rmcpClient?: boolean;
  configOverrides?: Record<string, CodexConfigOverrideValue>;
}

export interface CodexSharedProviderOptions {
  reasoningEffort?: ReasoningEffort;
  reasoningSummary?: ReasoningSummary;
  /**
   * @deprecated Ignored: Codex has no `model_reasoning_summary_format` setting
   * anymore, and Codex CLI >= 0.175 rejects the key.
   */
  reasoningSummaryFormat?: ReasoningSummaryFormat;
  textVerbosity?: ModelVerbosity;
  serviceTier?: ServiceTier;
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * @deprecated Ignored: Codex always uses the RMCP client for HTTP MCP servers
   * and has no `features.rmcp_client` flag anymore.
   */
  rmcpClient?: boolean;
  configOverrides?: Record<string, CodexConfigOverrideValue>;
}
