import type {
  LanguageModelV4FinishReason,
  LanguageModelV4Usage,
  SharedV4Warning,
} from '@ai-sdk/provider';
import type {
  CodexConfigOverrideValue,
  McpServerConfig,
  McpServerHttp,
  McpServerStdio,
} from './types-shared.js';
import { assertValidConfigOverrideKey, assertValidMcpServerName } from './config-key-utils.js';

export function createEmptyCodexUsage(): LanguageModelV4Usage {
  return {
    inputTokens: {
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: undefined,
      text: undefined,
      reasoning: undefined,
    },
    raw: undefined,
  };
}

function addOptionalTokens(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

function isRawUsageObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Sums numeric fields of two raw usage payloads. Non-numeric fields keep the
 * most recent value so the summed payload retains the provider's shape.
 */
function addRawUsage(
  a: LanguageModelV4Usage['raw'],
  b: LanguageModelV4Usage['raw'],
): LanguageModelV4Usage['raw'] {
  if (!isRawUsageObject(a)) return b;
  if (!isRawUsageObject(b)) return a;
  const sum: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    const previous = sum[key];
    sum[key] = typeof value === 'number' && typeof previous === 'number' ? previous + value : value;
  }
  return sum as LanguageModelV4Usage['raw'];
}

/**
 * Adds two usage records field by field. A field stays `undefined` only when
 * neither side reports it, so "not reported" remains distinct from zero.
 */
export function addCodexUsage(
  a: LanguageModelV4Usage,
  b: LanguageModelV4Usage,
): LanguageModelV4Usage {
  return {
    inputTokens: {
      total: addOptionalTokens(a.inputTokens.total, b.inputTokens.total),
      noCache: addOptionalTokens(a.inputTokens.noCache, b.inputTokens.noCache),
      cacheRead: addOptionalTokens(a.inputTokens.cacheRead, b.inputTokens.cacheRead),
      cacheWrite: addOptionalTokens(a.inputTokens.cacheWrite, b.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: addOptionalTokens(a.outputTokens.total, b.outputTokens.total),
      text: addOptionalTokens(a.outputTokens.text, b.outputTokens.text),
      reasoning: addOptionalTokens(a.outputTokens.reasoning, b.outputTokens.reasoning),
    },
    raw: addRawUsage(a.raw, b.raw),
  };
}

export function mapCodexCliFinishReason(reason?: string): LanguageModelV4FinishReason {
  switch (reason) {
    case 'stop':
    case 'end_turn':
    case undefined:
      return { unified: 'stop', raw: reason };
    case 'length':
    case 'max_tokens':
      return { unified: 'length', raw: reason };
    case 'content_filter':
      return { unified: 'content-filter', raw: reason };
    case 'tool_calls':
      return { unified: 'tool-calls', raw: reason };
    case 'error':
      return { unified: 'error', raw: reason };
    default:
      return { unified: 'other', raw: reason };
  }
}

/**
 * Codex CLI 0.143 retired the `on-failure` approval policy: the core config
 * only keeps it as a serde alias of `on-request`, and the app-server v2
 * protocol rejects it outright (`-32600 unknown variant 'on-failure'`).
 * Normalize the deprecated spelling so both providers always send `on-request`.
 */
export const DEPRECATED_APPROVAL_POLICY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'on-failure': 'on-request',
});

export function normalizeApprovalPolicyAlias<T>(value: T): T {
  if (typeof value !== 'string') return value;
  const normalized = DEPRECATED_APPROVAL_POLICY_ALIASES[value];
  return normalized === undefined ? value : (normalized as unknown as T);
}

export function isDeprecatedApprovalPolicyAlias(value: unknown): value is string {
  return typeof value === 'string' && Object.hasOwn(DEPRECATED_APPROVAL_POLICY_ALIASES, value);
}

/**
 * Deprecation messages for settings whose Codex config key no longer exists.
 * Older CLIs ignored the stale keys, but Codex CLI >= 0.175 aborts `codex exec`
 * on any unknown `-c` key, so the settings are accepted and never sent.
 */
export const IGNORED_SETTING_WARNINGS = Object.freeze({
  reasoningSummaryFormat:
    'reasoningSummaryFormat is deprecated and ignored: Codex CLI has no model_reasoning_summary_format setting anymore (>= 0.175 rejects the key).',
  rmcpClient:
    'rmcpClient is deprecated and ignored: Codex CLI always uses the RMCP client for HTTP MCP servers and has no features.rmcp_client flag anymore (>= 0.175 rejects the key).',
});

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

export function sanitizeJsonSchema(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonSchema(item));
  }

  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(obj)) {
    if (key === 'properties' && typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const props = val as Record<string, unknown>;
      const sanitizedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(props)) {
        sanitizedProps[propName] = sanitizeJsonSchema(propSchema);
      }
      result[key] = sanitizedProps;
      continue;
    }

    if (
      key === '$schema' ||
      key === '$id' ||
      key === '$ref' ||
      key === '$defs' ||
      key === 'definitions' ||
      key === 'title' ||
      key === 'examples' ||
      key === 'default' ||
      key === 'format' ||
      key === 'pattern'
    ) {
      continue;
    }

    result[key] = sanitizeJsonSchema(val);
  }

  return result;
}

export function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function mergeStringRecord(
  base?: Record<string, string>,
  override?: Record<string, string>,
): Record<string, string> | undefined {
  if (override !== undefined) {
    if (Object.keys(override).length === 0) return {};
    return { ...(base ?? {}), ...override };
  }
  if (base) return { ...base };
  return undefined;
}

function omitAuthorizationHeader(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'authorization'),
  );
}

export function mcpHttpHeadersWithBearerToken(
  server: McpServerHttp,
): Record<string, string> | undefined {
  const headers = server.httpHeaders ? { ...server.httpHeaders } : undefined;
  if (server.bearerToken === undefined) {
    return headers;
  }

  const hasAuthorizationHeader = Object.keys(headers ?? {}).some(
    (key) => key.toLowerCase() === 'authorization',
  );

  return {
    ...(headers ?? {}),
    ...(hasAuthorizationHeader ? {} : { Authorization: `Bearer ${server.bearerToken}` }),
  };
}

export function mergeSingleMcpServer(
  existing: McpServerConfig | undefined,
  incoming: McpServerConfig,
): McpServerConfig {
  if (!existing || existing.transport !== incoming.transport) {
    return { ...incoming };
  }

  if (incoming.transport === 'stdio') {
    const baseStdio = existing as McpServerStdio;
    const result: McpServerConfig = {
      transport: 'stdio',
      command: incoming.command,
      args: incoming.args ?? baseStdio.args,
      env: mergeStringRecord(baseStdio.env, incoming.env),
      cwd: incoming.cwd ?? baseStdio.cwd,
      enabled: incoming.enabled ?? existing.enabled,
      startupTimeoutSec: incoming.startupTimeoutSec ?? existing.startupTimeoutSec,
      toolTimeoutSec: incoming.toolTimeoutSec ?? existing.toolTimeoutSec,
      enabledTools: incoming.enabledTools ?? existing.enabledTools,
      disabledTools: incoming.disabledTools ?? existing.disabledTools,
    };
    return result;
  }

  const baseHttp = existing as McpServerHttp;
  const hasIncomingAuth =
    incoming.bearerToken !== undefined || incoming.bearerTokenEnvVar !== undefined;
  const bearerToken = hasIncomingAuth ? incoming.bearerToken : baseHttp.bearerToken;
  const bearerTokenEnvVar = hasIncomingAuth
    ? incoming.bearerTokenEnvVar
    : baseHttp.bearerTokenEnvVar;
  const baseHttpHeaders = hasIncomingAuth
    ? omitAuthorizationHeader(baseHttp.httpHeaders)
    : baseHttp.httpHeaders;

  const result: McpServerConfig = {
    transport: 'http',
    url: incoming.url,
    bearerToken,
    bearerTokenEnvVar,
    httpHeaders: mergeStringRecord(baseHttpHeaders, incoming.httpHeaders),
    envHttpHeaders: mergeStringRecord(baseHttp.envHttpHeaders, incoming.envHttpHeaders),
    enabled: incoming.enabled ?? existing.enabled,
    startupTimeoutSec: incoming.startupTimeoutSec ?? existing.startupTimeoutSec,
    toolTimeoutSec: incoming.toolTimeoutSec ?? existing.toolTimeoutSec,
    enabledTools: incoming.enabledTools ?? existing.enabledTools,
    disabledTools: incoming.disabledTools ?? existing.disabledTools,
  };

  return result;
}

export function mergeMcpServers(
  base?: Record<string, McpServerConfig>,
  override?: Record<string, McpServerConfig>,
): Record<string, McpServerConfig> | undefined {
  if (!base && !override) return undefined;

  const normalizedBase: Record<string, McpServerConfig> = {};
  for (const [rawName, server] of Object.entries(base ?? {})) {
    const name = assertValidMcpServerName(rawName);
    normalizedBase[name] = server;
  }

  if (!override) return normalizedBase;

  const merged: Record<string, McpServerConfig> = { ...normalizedBase };
  for (const [rawName, incoming] of Object.entries(override)) {
    const name = assertValidMcpServerName(rawName);
    const existing = merged[name];
    merged[name] = mergeSingleMcpServer(existing, incoming);
  }
  return merged;
}

export function mapUnsupportedSettingsWarnings(options: {
  temperature?: unknown;
  topP?: unknown;
  topK?: unknown;
  maxOutputTokens?: unknown;
  presencePenalty?: unknown;
  frequencyPenalty?: unknown;
  stopSequences?: unknown[];
  seed?: unknown;
  tools?: unknown;
  toolChoice?: unknown;
}): SharedV4Warning[] {
  const unsupported: SharedV4Warning[] = [];
  const add = (setting: unknown, name: string) => {
    if (setting !== undefined) {
      unsupported.push({
        type: 'unsupported',
        feature: name,
        details: `Codex CLI does not support ${name}; it will be ignored.`,
      });
    }
  };

  add(options.temperature, 'temperature');
  add(options.topP, 'topP');
  add(options.topK, 'topK');
  add(options.maxOutputTokens, 'maxOutputTokens');
  add(options.presencePenalty, 'presencePenalty');
  add(options.frequencyPenalty, 'frequencyPenalty');
  add(options.stopSequences?.length ? options.stopSequences : undefined, 'stopSequences');
  add(options.seed, 'seed');
  add(options.tools, 'tools');
  // ai@7 normalizes an unset toolChoice to { type: 'auto' } before calling the
  // provider, so a bare 'auto' carries no user intent — warn only for
  // meaningful choices ('required' | 'none' | 'tool').
  const toolChoice = options.toolChoice as { type?: unknown } | undefined;
  add(
    toolChoice !== undefined && toolChoice.type === 'auto' ? undefined : toolChoice,
    'toolChoice',
  );

  return unsupported;
}

export function mcpServersToConfigOverrides(
  mcpServers?: Record<string, McpServerConfig>,
): Record<string, CodexConfigOverrideValue> {
  const overrides: Record<string, CodexConfigOverrideValue> = {};
  const setOverride = (key: string, value: CodexConfigOverrideValue) => {
    assertValidConfigOverrideKey(key);
    overrides[key] = value;
  };

  if (!mcpServers) {
    return overrides;
  }

  for (const [rawName, server] of Object.entries(mcpServers)) {
    const name = assertValidMcpServerName(rawName);
    const prefix = `mcp_servers.${name}`;

    if (server.enabled !== undefined) {
      setOverride(`${prefix}.enabled`, server.enabled);
    }
    if (server.startupTimeoutSec !== undefined) {
      setOverride(`${prefix}.startup_timeout_sec`, server.startupTimeoutSec);
    }
    if (server.toolTimeoutSec !== undefined) {
      setOverride(`${prefix}.tool_timeout_sec`, server.toolTimeoutSec);
    }
    if (server.enabledTools !== undefined) {
      setOverride(`${prefix}.enabled_tools`, server.enabledTools);
    }
    if (server.disabledTools !== undefined) {
      setOverride(`${prefix}.disabled_tools`, server.disabledTools);
    }

    if (server.transport === 'stdio') {
      setOverride(`${prefix}.command`, server.command);
      if (server.args !== undefined) setOverride(`${prefix}.args`, server.args);
      if (server.env !== undefined) setOverride(`${prefix}.env`, server.env);
      if (server.cwd) setOverride(`${prefix}.cwd`, server.cwd);
    } else {
      setOverride(`${prefix}.url`, server.url);
      if (server.bearerTokenEnvVar !== undefined) {
        setOverride(`${prefix}.bearer_token_env_var`, server.bearerTokenEnvVar);
      }
      const httpHeaders = mcpHttpHeadersWithBearerToken(server);
      if (httpHeaders !== undefined) setOverride(`${prefix}.http_headers`, httpHeaders);
      if (server.envHttpHeaders !== undefined) {
        setOverride(`${prefix}.env_http_headers`, server.envHttpHeaders);
      }
    }
  }

  return overrides;
}
