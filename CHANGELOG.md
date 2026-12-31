# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

<!-- Merged to main but not yet published. Fold into the next release's entry and choose the version bump accordingly. -->

## [2.5.0] - 2026-12-31

### Changed

- Raise the validated Codex CLI baseline to 0.180.x (#55): the optional `@openai/codex` dependency moves from `^0.156.1` to `^0.180.0`, and the app-server default `minCodexVersion` (`DEFAULT_MIN_CODEX_VERSION`) from `0.156.0` to `0.180.0` (set `minCodexVersion` explicitly to accept older CLIs). This also unblocks `gpt-6.2-sol` and `gpt-6.3-astra`, the new default model, which the backend rejects for the previously bundled 0.156.1 ("The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account").
- The exec provider's default `approvalMode` is now `'never'` (previously `'on-request'`) (#55). Codex CLI < 0.174 forced `never` on headless runs, so the old default had no effect. Newer CLIs honor it, and 0.180 would let an automatic reviewer approve commands outside the sandbox on eligible sessions (OpenAI provider, `workspace-write`). Set `approvalMode: 'on-request'` to opt in to that, also if you relied on `approvals_reviewer = "auto_review"` in `config.toml`.
- The app-server provider sends `approvalsReviewer: 'user'` on `thread/start` and `thread/resume`, so approval requests keep reaching your `serverRequests` handlers / `autoApprove` (#55). Codex CLI 0.180 would otherwise hand them to its automatic reviewer on eligible sessions, even with no approval setting at all in a trusted project. The default takes precedence over `approvals_reviewer` in `config.toml`; opt in to automatic review with the new `approvalsReviewer` setting or `configOverrides.approvals_reviewer`.
- Examples use `gpt-6.2-sol` (previously `gpt-6-sol`, now a legacy model in the Codex catalog) and set `minCodexVersion: '0.180.0'`; docs use `gpt-6.3-astra` as the placeholder model. The integration smoke-test default model is `gpt-6.2-sol`, and `CodexModelId` gains `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-sol` and `gpt-6.1-terra`.

Two Codex changes can affect exec calls after the upgrade:

- Codex CLI >= 0.175 only accepts a fixed list of existing config keys in `-c`, so an unlisted key in `configOverrides` fails the call with `unknown configuration field`. Remove retired keys such as `experimental_resume`, which our docs used to suggest.
- Codex CLI >= 0.169 ignores a project's `.codex/config.toml`, including its MCP servers, until the project is trusted. Servers passed through `mcpServers` are not affected (see [troubleshooting](docs/ai-sdk-v7/troubleshooting.md#project-config-or-mcp-servers-are-ignored-in-exec-mode)).

### Added

- `approvalsReviewer` app-server setting (`'user'` by default, or `'auto_review'`), for `defaultSettings` and individual models. An explicit value is also sent on every `turn/start`, including session `injectMessage()` turns. There is no per-call override because Codex would keep it for the thread's later turns. The `AppServerApprovalsReviewer` type is exported, and the vendored `ThreadStartParams`, `ThreadResumeParams`, `TurnStartParams` and `ThreadStartResponse` types gain the field.
- Reasoning effort `'persistent'` (advertised by `gpt-6.3-astra`) is accepted by `reasoningEffort` (exec) and `effort` (app-server), including per call, and listed in `CODEX_REASONING_EFFORTS`. It gives a single turn a time budget of up to 24 hours; pass an `abortSignal` to cap it.
- `CodexErrorInfo` and its validator list the error codes added since Codex 0.156: `apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`, `organizationSpendLimitExceeded`, `gatewaySpendLimitExceeded`, `flexUnavailable`, `modelNotFound`, `policyCapacityUnavailable`, `inferenceHookDenied`, `bioPolicy` and `tooManyDenials`. They were already accepted through the string catch-all.
- Protocol compatibility fixtures captured from a real Codex 0.180.0 app-server turn on `gpt-6.2-sol`.

### Fixed

- `reasoningSummaryFormat` and `rmcpClient: true` no longer fail every exec call on Codex CLI >= 0.175 (`Error: unknown configuration field ... for -c/--config`) (#55). Codex had already dropped the `model_reasoning_summary_format` and `features.rmcp_client` keys behind them and used to ignore them; the exec provider no longer sends either key. The app-server provider also stops sending `features.rmcp_client`, which Codex ignored with a config warning.
- Exec `usage` covers the whole run when a goal is active (#55). Codex CLI >= 0.178 keeps `codex exec` running until the goal ends and reports each turn separately; the provider kept only the last turn and undercounted the rest.

### Deprecated

- `reasoningSummaryFormat` (exec) and `rmcpClient` (both providers) have no effect anymore. They are still accepted, and warn from `validateExecSettings` / `validateAppServerSettings` and once per model instance at call time.

## [2.4.0] - 2026-11-01

### Added

- `serviceTier` setting to enable Codex fast mode in both providers (#52). Known values are `'fast'` (Codex maps it to the catalog tier `priority`), `'ultrafast'` (GPT-6 Astra / GPT-6.1 Sol on eligible plans) and `'default'` (explicit standard speed, e.g. to override a `service_tier` set in `~/.codex/config.toml`); any other non-empty string is passed through as a catalog tier id, because Codex warns and omits a tier the active model does not advertise instead of failing (`listModels()` reports each model's `serviceTiers` / `defaultServiceTier`). The exec provider emits `-c service_tier="<tier>"`, quoted as a TOML string so numeric- or boolean-looking ids do not abort the run (before `configOverrides`, so an explicit `configOverrides.service_tier` still wins); the app-server provider sends the model-level `serviceTier` on `thread/start`, `thread/resume` and every `turn/start` (protocol fields present since Codex 0.153, covered by the 0.156 baseline); `undefined` sends nothing. Per-call overrides via `providerOptions['codex-cli'].serviceTier` / `providerOptions['codex-app-server'].serviceTier` take precedence over model settings and apply to that call only: the app-server provider sends them as `turn/start` `serviceTierForTurn`, so they never change the tier of a persistent or resumed thread or leak into later calls and session `injectMessage()` turns. With a ChatGPT login, fast mode consumes included usage at 2.5x the standard rate (Ultrafast 8x); API-key users pay the API fast-mode price. The `ServiceTier` type and the `CODEX_SERVICE_TIERS` constant are exported.
- Vendored protocol types gain the service tier fields: `serviceTier` on `ThreadStartParams`, `ThreadResumeParams`, `TurnStartParams` and `ThreadStartResponse`, `serviceTierForTurn` on `TurnStartParams`, and `serviceTiers` / `defaultServiceTier` / `additionalSpeedTiers` on `ModelInfo` (what `listModels()` returns). `ModelInfo` and the new `ModelServiceTier` are exported by name from the package entry point.
- `fast-mode.mjs` examples for both providers (`examples/exec/fast-mode.mjs`, `examples/app-server/fast-mode.mjs`).

## [2.3.0] - 2026-09-22

### Fixed

- App-server `usage` now covers the whole turn instead of only its final model response (#49). Codex emits a `thread/tokenUsage/updated` notification after each model response, and an agentic turn (tool calls, file reads, edits) makes many; the provider overwrote each update with the next, so `generateText` / `streamText` usage and any cost derived from it were undercounted, often by an order of magnitude. Usage is now summed across the turn, counting each notification by how far the thread's cumulative `tokenUsage.total` advanced since the previous snapshot. That skips notifications that add no new usage (snapshots Codex re-emits on rate-limit updates or a failed and retried response stream, compaction estimates, context-window resets), which summing `tokenUsage.last` would double count. The first notification of a turn is measured against the thread's last known total from an earlier turn (including the snapshot Codex replays when a thread is resumed), so a resumed thread (`threadId`) never counts earlier turns; with no earlier snapshot, the notification's `last` is used. `usage.raw` is the summed Codex breakdown (same camelCase shape as before). Expect reported usage to rise for multi-step turns after upgrading; the new numbers match Codex's own session log.
- Cache-write tokens are no longer hard-coded to `0` in either provider (#49). The app-server maps `cacheWriteInputTokens` and the exec provider maps `cache_write_input_tokens` into `inputTokens.cacheWrite` and subtract them from `noCache`. When Codex omits the field, `cacheWrite` is now `undefined` rather than `0`, so "not reported" stays distinct from "reported as zero". The exec provider also maps `reasoning_output_tokens` into `outputTokens.reasoning` (previously always `undefined`). `TokenUsageBreakdown` and its validator gain the optional `cacheWriteInputTokens` field.
- `CodexErrorInfo` and `TurnError` are now exported by name from the package entry point. 2.2.1 described `CodexErrorInfo` as exported, but it was only reachable structurally through the exported `Turn` / `ErrorNotification` types (`Turn['error']['codexErrorInfo']`); `import type { CodexErrorInfo } from 'ai-sdk-provider-codex-cli'` now works. Same fix as 1.4.1 on the AI SDK v6 line (#47).

### Changed

- Raise the validated Codex CLI baseline to 0.156.x: the optional `@openai/codex` dependency moves from `^0.153.4` to `^0.156.1`, and the app-server default `minCodexVersion` (`DEFAULT_MIN_CODEX_VERSION`) from `0.153.0` to `0.156.0` (set `minCodexVersion` explicitly to accept older CLIs). This also unblocks `gpt-6-sol`, which the backend rejects for Codex CLI < 0.155.0 ("The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account"), including the previously bundled 0.153.4.
- Examples now use `gpt-6-sol` and explicitly select medium reasoning effort (previously `gpt-6-astra`, mostly inheriting the effort from the user's Codex config; examples that demonstrate contrasting effort levels keep them) and set `minCodexVersion: '0.156.0'`. The integration smoke-test default model is `gpt-6-sol`, and `CodexModelId` gains `gpt-6-sol` and `gpt-6-luna`.

## [2.2.1] - 2026-09-09

### Fixed

- The exported `CodexErrorInfo` type now matches the string codes the app-server validator accepts: it lists the Codex 0.153 error codes (`rateLimitExceeded`, `sessionBudgetExceeded`, `misalignmentPolicyViolation`) alongside the existing ones and carries the validator's forward-compat `(string & {})` member, so consumers can represent and compare against newer string codes without casts or no-overlap errors. Object variants stay explicitly enumerated (no open object catch-all) so `'httpConnectionFailed' in info` narrowing keeps working. The validator's enum lists the three new codes explicitly (they were already accepted through the catch-all).

## [2.2.0] - 2026-09-09

### Changed

- Update the optional `@openai/codex` dependency from `^0.144.0` to `^0.153.4`, making Codex CLI 0.153.x (the line that introduced `gpt-6-astra`) the validated support baseline for both `codexExec` and `codexAppServer` (same drift class as #36/#38: a caret on a 0.x version only allows patch-level updates, so the bundled CLI could silently shadow a newer global install via `node_modules/.bin`).
- Raise the app-server default `minCodexVersion` from `0.144.0` to `0.153.0` to match the new baseline (set `minCodexVersion` explicitly to accept older CLIs). The default now lives in a single exported constant, `DEFAULT_MIN_CODEX_VERSION`.
- The exec provider's default `approvalMode` is now `'on-request'` (previously the retired `'on-failure'`), sent as `-c approval_policy=on-request`. The deprecated `fullAuto` path defaults to `'never'` instead (see Fixed).
- Refresh example and docs baseline references (`gpt-6-astra` as the example model, `approvalPolicy: 'on-request'`, `minCodexVersion: '0.153.0'`), the integration smoke-test default model, and the lockfile for the new Codex baseline. `CodexModelId` gains the current catalog slugs (`gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.3-codex-spark`).

### Added

- Reasoning efforts `'max'` and `'ultra'` (Codex CLI >= 0.149; exposed by the `gpt-6-astra` / `gpt-5.6` families) are accepted by `reasoningEffort` (exec), `effort` (app-server) and the runtime top-level `reasoning` mapping; the full list is exported as `CODEX_REASONING_EFFORTS` and shared by every zod schema (`reasoningEffortSchema`).
- App-server `approvalPolicy` accepts the current protocol-shaped `{ granular: { sandbox_approval, rules, mcp_elicitations, skill_approval?, request_permissions? } }` object.
- Protocol compatibility fixtures captured from a real Codex 0.153.4 app-server turn on `gpt-6-astra` (thread/turn metadata, `agentMessage` items with `delivery`/`questions`, token usage with `cacheWriteInputTokens`, new `codexErrorInfo` codes) and the 0.153.4 `codex exec --json` stream.

### Fixed

- `fullAuto: true` no longer crashes on Codex CLI >= 0.147, which removed `codex exec --full-auto` (`error: unexpected argument '--full-auto'`). The flag now defaults the emitted sandbox to `workspace-write` (`-c sandbox_mode=workspace-write`) and the approval policy to `never` (`-c approval_policy=never`, which is what `--full-auto` pinned even when `approvals_reviewer = "auto_review"` is configured), and keeps its precedence over `dangerouslyBypassApprovalsAndSandbox`. Explicit `sandboxMode` / `approvalMode` settings (including provider `defaultSettings`) win over those defaults, and a later `configOverrides.approval_policy` can replace the emitted policy. To migrate, set `sandboxMode: 'workspace-write'` and `approvalMode: 'never'`, and drop `dangerouslyBypassApprovalsAndSandbox` if it was configured alongside `fullAuto`.
- The exec provider no longer leaves its temporary `--output-last-message` file (containing the full response) behind: now that the `agent_message` item is read from the JSONL stream, the provider-owned file and its temp directory are removed after every call (success, failure, and abort). A caller-supplied `outputLastMessageFile` is never deleted.
- A failed `codex` spawn in exec mode (for example `ENOENT` when `codexPath` points at a missing binary) now rejects the request with an `APICallError` instead of escaping the child's `error` listener as an uncaught exception that crashed the host process.
- The app-server "unknown subcommand" hint now reports the configured `minCodexVersion` instead of always printing the default.
- `approvalPolicy: 'on-failure'` no longer fails every app-server call on Codex >= 0.144 (`-32600 Invalid request: unknown variant 'on-failure'`); it is translated to `'on-request'` on `thread/start`, `thread/resume` and `turn/start` with a one-time warning. The exec provider applies the same translation instead of relying on the CLI's serde alias.
- The legacy `approvalPolicy: { reject: … }` object (never valid on the Codex versions this package supports) is translated to the equivalent `{ granular: … }` policy with inverted flags.
- The exec provider now recognizes the `agent_message` item type actually emitted by `codex exec --json` (previously only the legacy `assistant_message` spelling was matched, so final text was always recovered from the `--output-last-message` file).

### Deprecated

- `fullAuto` (exec), `'on-failure'` (exec `approvalMode` and app-server `approvalPolicy`) and the app-server `{ reject: … }` approval object. They keep working through the translations above and emit warnings from `validateExecSettings` / `validateAppServerSettings` (and, for the approval aliases, once per model instance at call time).

## [2.1.2] - 2026-07-22

### Security

- The exec provider no longer places an inline MCP HTTP `bearerToken` on the spawned codex command line (previously serialized as `-c mcp_servers.<name>.http_headers.Authorization=Bearer <token>`, readable by any local process via `ps` or `/proc/<pid>/cmdline`). The token is now passed through a synthesized child-environment variable (`CODEX_MCP_<NAME>_BEARER_TOKEN`) referenced via `bearer_token_env_var` (#42). If both `bearerToken` and `bearerTokenEnvVar` are set, `bearerTokenEnvVar` wins and the inline token is ignored with a warning; an explicit `Authorization` entry in `httpHeaders` still takes precedence over `bearerToken`. The app-server transport is unaffected (MCP config travels over JSON-RPC stdin, not argv). Prefer `bearerTokenEnvVar` over inline `bearerToken`, and keep secrets out of `httpHeaders` (values ride argv) — use `envHttpHeaders` instead.

## [2.1.1] - 2026-07-10

### Fixed

- Surface a trimmed tail of captured stderr in app-server crash and initialization-failure messages (#39), making the root cause visible without inspecting `error.data.stderr`; report startup ENOENT failures with an installation-integrity hint instead of the misleading minimum-version hint; and apply the version hint when `unknown subcommand` appears only in stderr.

## [2.1.0] - 2026-07-10

### Changed

- Update the optional `@openai/codex` dependency from `^0.142.5` to `^0.144.0`, making Codex CLI 0.144.x the validated support baseline for both `codexExec` and `codexAppServer` (same drift class as #36 on the 1.x line: a caret on a 0.x version only allows patch-level updates, so the bundled CLI could silently shadow a newer global install via `node_modules/.bin`).
- Raise the app-server default `minCodexVersion` from `0.142.5` to `0.144.0` to match the new baseline (set `minCodexVersion` explicitly to accept older CLIs).
- Refresh example and docs baseline references, and the lockfile, for the new Codex baseline.

## [2.0.0] - 2026-07-06

### Breaking Changes

- **AI SDK v7 migration** - This release requires AI SDK v7 and is incompatible with AI SDK v6
- **Provider interface**: `LanguageModelV3` → `LanguageModelV4`, `ProviderV3` → `ProviderV4` (native implementation, no compatibility layer)
- **Specification version**: `specificationVersion` changed from `'v3'` to `'v4'` on both providers and models
- **Node.js >= 22 required**: the supported `engines` floor moves from Node 18 to Node 22
- **ESM-only package**: the CJS build, the `require` export condition, and the `main`/`module` fields are removed; consume via `import` (or dynamic `import()` from CommonJS)
- **Legacy model properties removed**: v6-era model properties are gone in favor of the v4 model surface; models now expose the v4 `supportedUrls` map (currently `{}`)
- **`zod` peer dependency is Zod 4 only**: `^4.1.8` (Zod 3 is not supported). Importing under Zod 3 throws because `.refine().passthrough()` is unavailable on Zod 3's `ZodEffects`. 1.x allowed `zod@^3.0.0 || ^4.0.0`.

### Added

- **Top-level `reasoning` call option**: AI SDK v7's `reasoning` option (`'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'`) maps to Codex reasoning effort in both provider modes. Provider-specific options keep precedence (`providerOptions['codex-cli'].reasoningEffort` / `providerOptions['codex-app-server'].effort` win when set), `'provider-default'` leaves configured defaults untouched, and unsupported values emit an `unsupported` warning instead of failing
- **v4 content handling**:
  - v4 tagged file data (`{ type: 'data' | 'url' | 'reference' | 'text' }`) is accepted for file/image message parts, with legacy untagged data shapes still supported for compatibility
  - canonical v4 tool-result file content is rendered into prompt text across its `data`/`url`/`reference`/`text` variants, with warnings for unrecognized data types
  - `custom` content parts (in prompts and tool results) and assistant `reasoning-file` parts are skipped with explicit `unsupported` warnings

### Changed

- Dependencies updated for AI SDK v7:
  - `@ai-sdk/provider`: ^4.0.0
  - `@ai-sdk/provider-utils`: ^5.0.0
  - `ai` (dev): ^7.0.0
- `zod` peer dependency narrowed to `^4.1.8` (Zod 4 only; see Breaking Changes)
- Model discovery guidance: documentation no longer maintains a static model catalog; use `listModels()` / `provider.listModels()` — available slugs follow your installed Codex CLI
- Optional `@openai/codex` dependency: `^0.130.0` → `^0.142.5`; app-server protocol types synced with and release-tested against Codex CLI 0.142.5

### Migration from AI SDK v6

AI SDK v6 users should stay on the 1.x package line via the `ai-sdk-v6` dist-tag:

```bash
npm i ai@^6 ai-sdk-provider-codex-cli@ai-sdk-v6
```

See [docs/ai-sdk-v7/migration-v6-to-v7.md](docs/ai-sdk-v7/migration-v6-to-v7.md) for the full migration guide.

### Version Compatibility

| Package line      | AI SDK | npm tag               | Git branch  | Status                       |
| ----------------- | ------ | --------------------- | ----------- | ---------------------------- |
| 2.x               | v7     | `latest`, `ai-sdk-v7` | `main`      | Active development           |
| 1.x               | v6     | `ai-sdk-v6`           | `ai-sdk-v6` | Maintenance                  |
| 0.7.x             | v5     | `ai-sdk-v5`           | `ai-sdk-v5` | Maintenance / critical fixes |
| `0.1.0-ai-sdk-v4` | v4     | `ai-sdk-v4`           | `ai-sdk-v4` | Frozen                       |

## [1.2.2] - 2026-06-11

### Fixed

- Handle the `mcpServer/elicitation/request` server request introduced by Codex CLI >= 0.139 so MCP tool calls are no longer always rejected (#33). MCP tool call approval elicitations (`_meta.codex_approval_kind === 'mcp_tool_call'`) are accepted when `autoApprove` is `true` and declined otherwise; all other elicitations (for example plugin install suggestions and URL elicitations) are declined instead of failing with JSON-RPC `-32601`.

### Added

- New typed `onMcpElicitation` handler on `serverRequests` for custom MCP elicitation handling; `onUnhandled` is still consulted as a fallback for this method, preserving existing workarounds.

## [1.2.1] - 2026-05-25

### Fixed

- Mark provider-executed Codex tools as dynamic in AI SDK streams so app-server tools such as `exec`, `patch`, and `web_search`, plus exec-mode tool events, are not rejected as unavailable caller tools when consumed through `toUIMessageStream()`.

## [1.2.0] - 2026-05-15

### Changed

- Update the optional `@openai/codex` dependency from `^0.105.0` to `^0.130.0`, making Codex CLI 0.130.x the validated support baseline for both `codexExec` and `codexAppServer`.
- Raise app-server minimum/default Codex CLI version references to `0.130.0`.
- Refresh examples and README snippets to use `gpt-5.5` as the current example model.
- Refresh AI SDK v6 patch-level lockfile dependencies and related maintenance tooling patches.

### Fixed

- Honor incoming HTTP MCP auth precedence when merging server configs: per-call `bearerToken` and `bearerTokenEnvVar` overrides now remove stale inherited `Authorization` headers while preserving explicit incoming `httpHeaders.Authorization`.
- Tighten app-server example expectations for newer Codex CLI streaming, raw chunk, logging, long prompt, and multiple shell-tool behavior.

## [1.1.0] - 2026-02-27

### Added

- **App-server v2 architecture** (`createCodexAppServer`) with persistent JSON-RPC lifecycle and dedicated internal modules:
  - `AppServerRpcClient` for process management, handshake/version validation, request correlation, reconnect/idle-timeout behavior, and server-request dispatch
  - `AppServerNotificationRouter` for protocol event routing
  - `AppServerStreamEmitter` for AI SDK stream part emission
  - `AppServerSession` for session-scoped actions
- **Mid-execution session controls**:
  - `onSessionCreated` callback on app-server settings/provider options
  - `session.injectMessage(...)` and `session.interrupt()` support
- **Thread ergonomics for app-server mode**:
  - `threadMode` (`stateless` default, `persistent` opt-in)
  - `resume` shorthand for continuing an existing thread
- **Instruction settings for app-server threads**:
  - `baseInstructions`
  - `developerInstructions`
- **Model discovery API**:
  - New standalone `listModels()` helper (spawns temporary app-server client and disposes it safely)
  - Provider method `provider.listModels(...)`
- **Explicit provider lifecycle aliases**:
  - `provider.close()`
  - `provider.dispose()`
- **Local MCP/tooling helpers**:
  - `tool(...)`
  - `createLocalMcpServer(...)`
  - `createSdkMcpServer(...)`
- **Stream UX parity improvements for app-server mode**:
  - reasoning delta support (modern + legacy notification methods)
  - text/reasoning lifecycle parts (`text-start/end`, `reasoning-start/end`)
  - approval request stream parts (`tool-approval-request`)
  - tool output delta mapping (`item/commandExecution/outputDelta`, `item/fileChange/outputDelta`)
  - optional raw chunk emission via `includeRawChunks`
- **Remote image URL support in app-server mode**:
  - model advertises `supportsImageUrls = true`
  - HTTP/HTTPS image URLs are passed directly as app-server image inputs
- **Tool execution statistics in finish metadata**:
  - `providerMetadata['codex-app-server'].toolExecutionStats`
  - includes total calls, by-type counts, and duration aggregation
- **App-server compatibility fixtures/tests expanded**:
  - reasoning delta fixtures
  - output delta fixtures
  - additional router behavior/unit coverage
- **Migration guide added**:
  - `docs/ai-sdk-v5/migration-app-server-v2.md`
- **Validation tooling for docs/examples**:
  - `validate:docs` checks markdown links and example command paths
  - `validate:examples:app-server` executes app-server examples and validates output expectations
  - example validation fails on unexpected repository changes/artifacts produced during runs
- **App-server settings surface (canonical)**:
  - `approvalPolicy` / `sandboxPolicy`
  - `effort` / `summary`
  - `serverRequests` (typed handler map)
- **Strict app-server provider/options validation**:
  - legacy app-server alias keys are rejected by app-server validation
- **App-server default behavior**:
  - `threadMode` remains `stateless` by default
  - explicit `threadId` still takes precedence over automatic persistent reuse
- **Standalone model-list helper naming**:
  - canonical helper is `listModels()`
- **Case-tolerant protocol item handling**:
  - item type routing normalizes casing for safer cross-version compatibility
- **Examples reorganized and expanded**:
  - split into `examples/exec/` and `examples/app-server/`
  - removed redundant `*-gpt-5-codex.mjs` duplicate scripts (canonical examples now cover each flow once)
  - app-server examples updated to canonical field names
  - app-server-only examples added (`list-models`, `session-injection`, `local-mcp-tool`, `abort`, `raw-chunks`, `usage-metadata`)
- **Security: `file://` image URL rejection**: `file://` URLs passed as image inputs are rejected to prevent arbitrary file reads. Local-image path input via the dedicated flow is unaffected. Applies to both exec and app-server providers.
- **Security: strict base64 validation for image inputs**: Raw base64 strings are validated (charset, length, round-trip decode) before constructing `data:` URLs, preventing silently malformed image payloads.
- **Security: MCP server name validation**: MCP server names must match `^[A-Za-z0-9_-]+$`. Names containing dots, equals signs, whitespace, or other special characters are rejected at both schema validation and runtime. Applies to both exec and app-server providers.
- **Security: config override key validation**: Config override keys must match `^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`. Keys containing equals signs, empty path segments, newlines, or other special characters are rejected. Applies to both exec and app-server providers.
- **App-server notification schema enforcement**: Notifications that fail schema validation for known methods are dropped with a warning instead of being forwarded to downstream handlers.
- **App-server thread-scoped notification routing**: Notifications without an explicit `threadId` are not routed to per-thread routers, preventing duplicate event processing in multi-thread scenarios.
- **App-server `codexErrorInfo` typed validation**: `codexErrorInfo` fields are validated with a full typed Zod union schema (string literals + object variants).
- **App-server JSON-mode emitter bounded buffering**: The stream emitter in `jsonModeLastTextBlockOnly` mode uses O(1) bounded buffering (current + last-completed block) instead of accumulating all text blocks.

### Fixed

- **JSON-RPC response/error parsing ambiguity**: prevent error responses from being interpreted as successful result responses.
- **App-server feature gating diagnostics**:
  - `UnsupportedFeatureError` added for explicit unsupported capability paths (e.g., `model/list` not supported).
- **Stream/generate parity**:
  - `doGenerate` now aggregates from the same routed stream/event path as `doStream`, reducing divergence and duplicated event handling logic.
- **`doGenerate` content completeness (app-server)**:
  - generation results now retain streamed reasoning/tool parts (`reasoning`, `tool-call`, `tool-result`, plus text) instead of returning text-only content.
- **`doGenerate` content completeness (exec/legacy provider)**:
  - generation results now retain streamed tool parts (`tool-call`, `tool-result`, plus text) instead of returning text-only content.
- **Unknown-usage semantics aligned to AI SDK v3**:
  - default usage fields now use `undefined` when token counts are unknown (instead of `0`), avoiding false precision in telemetry.
- **Unsupported-setting warnings coverage**:
  - added explicit unsupported warning for `maxOutputTokens` (ignored by Codex providers).
- **Authentication error detection**: `isAuthenticationError` now checks `data.code` for `'401'`/`'unauthorized'`/`'auth'` instead of the unreachable `exitCode === 401` comparison.
- **App-server crash handler child cleanup**: `handleCrash` now sends `SIGTERM` to the child process before clearing the reference, preventing orphaned processes.
- **App-server idle-timeout state cleanup**: Idle-timeout shutdown now clears all bookkeeping (thread locks, request contexts, completed turn IDs) so restart state is clean.
- **App-server cancel-before-turn-id race**: Cancelling a stream after `turn/start` is requested but before `turnId` is assigned now closes the stream immediately and issues a late interrupt when the turn ID arrives, instead of leaving the stream open indefinitely.

### Migration Notes (App-Server Users)

If you use `createCodexAppServer`, migrate to canonical keys:

- `approvalMode` -> `approvalPolicy`
- `sandboxMode` -> `sandboxPolicy`
- `reasoningEffort` -> `effort`
- `reasoningSummary` -> `summary`

`codexExec` / `codexCli` compatibility exports remain available for existing exec-mode users.

### Migration Notes (All Users from 1.0.x)

The following hardening changes apply to both exec and app-server providers:

- `file://` image URL strings are no longer accepted. Use `data:` URLs, raw base64 strings, or binary inputs instead.
- MCP server names must match `^[A-Za-z0-9_-]+$`. Rename any servers using dots, spaces, or special characters.
- Config override keys must match `^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`. Keys with empty segments or special characters must be corrected.

## [1.0.5] - 2026-01-17

### Fixed

- **Windows command line limit and special character escaping**: Fix bug where long prompts or prompts containing special characters (Chinese text, newlines, backticks, template literals) would fail on Windows due to command line length limits (~8191 chars) and shell escaping issues. Prompts are now passed via stdin instead of command line arguments. (#22)

### Changed

- Update `@openai/codex` optional dependency from `^0.77.0` to `^0.87.0`

## [1.0.4] - 2026-01-01

### Fixed

- **Image + prompt argument parsing**: Fix bug where using images with `streamText` caused "No prompt provided via stdin" error. Codex CLI's `--image` flag uses greedy argument parsing (`num_args = 1..`), which consumed the prompt text as an additional image path. Now adds `'--'` separator before the prompt when images are present to explicitly mark end of flags. (#19)

## [1.0.3] - 2025-12-29

### Fixed

- **codexPath executable support**: Fix bug where providing an explicit `codexPath` to a native executable (e.g., Homebrew's `/opt/homebrew/bin/codex`) was incorrectly executed via `node`, causing `SyntaxError: Invalid or unexpected token`. Now correctly distinguishes between JS entrypoints (`.js`, `.mjs`, `.cjs`) and native executables. (#15)

## [1.0.2] - 2025-12-28

### Added

- **GPT-5.2 model support**: Add `gpt-5.2`, `gpt-5.2-codex`, and related model slugs to documentation
- **`'none'` reasoning effort**: Add `'none'` to `ReasoningEffort` type - the default for GPT-5.1+ models (no extra reasoning). `'minimal'` retained as backwards-compatible alias for older GPT-5 slugs.

## [1.0.1] - 2025-12-28

### Changed

- Update `@openai/codex` optional dependency from `^0.60.1` to `^0.77.0`

### Removed

- **BREAKING:** Remove `includePlanTool` setting - The `--include-plan-tool` CLI flag was removed in Codex CLI 0.48.0 (Oct 2025). The plan tool is now always enabled by default; no configuration needed.

### Fixed

- Fix `streaming-multiple-tools.mjs` example where `part.input` could be an object instead of a string, causing `substring is not a function` error

## [1.0.0] - 2025-12-27

### Breaking Changes

- **AI SDK v6 stable migration** - This release requires AI SDK v6 stable and is incompatible with AI SDK v5
- **Provider interface**: `LanguageModelV2` → `LanguageModelV3`, `ProviderV2` → `ProviderV3`
- **Specification version**: `specificationVersion` changed from `'v2'` to `'v3'`
- **Warning format**: Changed from `{ type: 'unsupported-setting', setting: ... }` to `{ type: 'unsupported', feature: ... }`
- **Finish reason format**: Changed from string to object:

  ```typescript
  // Old (v5)
  finishReason: 'stop'

  // New (v6)
  finishReason: { unified: 'stop', raw: undefined }
  ```

- **Usage structure**: Changed from flat to hierarchical format with `raw` field:

  ```typescript
  // Old (v5)
  { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 1 }

  // New (v6)
  {
    inputTokens: { total: 10, noCache: 9, cacheRead: 1, cacheWrite: 0 },
    outputTokens: { total: 5, text: undefined, reasoning: undefined },
    raw: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 1 }
  }
  ```

- **Method rename**: `textEmbeddingModel()` → `embeddingModel()` (throws `NoSuchModelError`)

### Changed

- Dependencies updated to stable versions:
  - `@ai-sdk/provider`: ^3.0.0
  - `@ai-sdk/provider-utils`: ^4.0.1
  - `ai` (dev): ^6.0.3
- Examples updated for v6 stable patterns (nested usage access, finish reason object)

### Migration from AI SDK v5

For AI SDK v5 users:

```bash
npm install ai-sdk-provider-codex-cli@ai-sdk-v5 ai@^5.0.0
```

### Version Compatibility

| Provider Version | AI SDK Version | NPM Installation                                      |
| ---------------- | -------------- | ----------------------------------------------------- |
| 1.x.x            | v6             | `npm i ai-sdk-provider-codex-cli ai@^6.0.0`           |
| 0.x.x            | v5             | `npm i ai-sdk-provider-codex-cli@ai-sdk-v5 ai@^5.0.0` |

## [1.0.0-beta.1] - 2025-12-15

### Notes

- Beta release for AI SDK v6 beta - superseded by 1.0.0 stable

## [0.7.0] - 2025-12-15

### Added

- **Multimodal image support** via `--image` flag (#10)
  - Supports base64 data URLs, raw base64 strings, Buffer, ArrayBuffer, and Uint8Array
  - Images extracted from AI SDK message parts and passed to Codex CLI as temp files
  - Automatic cleanup of temp image files after request completion

## [0.6.0] - 2025-11-21

### Added

- **First-class MCP configuration**: `mcpServers` and `rmcpClient` settings map directly to Codex CLI MCP config keys (stdio + HTTP/RMCP), with per-call overrides, validation, and tests.
- **Documentation and examples**: README, docs, and examples now show MCP server setup without relying on `configOverrides`.
- **Add-dirs support**: New `addDirs` setting (array of strings) to expose additional directories to the model context (maps to `--add-dir`).

### Fixed

- **File Preservation**: The `outputLastMessageFile` is no longer deleted after execution if the user explicitly provided the path. Auto-generated temp files are still cleaned up.

## [0.5.0] - 2025-10-21

### Added

- **Comprehensive logging system** with configurable verbosity and custom logger support
  - Added `debug` and `info` log levels to complement existing `warn` and `error` levels
  - New `verbose` setting to control debug/info logging visibility (default: `false` for clean production output)
  - New `logger` setting for custom logger support or `false` to disable all logging
  - `Logger` interface: Standardized four-level logging (debug, info, warn, error)
  - Default logger with level tags: `[DEBUG]`, `[INFO]`, `[WARN]`, `[ERROR]` prefixes
  - Detailed execution tracing including request/response flow, stream events, and process lifecycle
  - When `verbose: false` (default), only `warn` and `error` messages are logged
  - When `verbose: true`, all log levels including `debug` and `info` are logged
  - `createVerboseLogger()` utility that filters debug/info logs based on verbose mode
  - `this` context preservation via `.bind()` for class-based custom loggers
- **Logging examples:**
  - `examples/logging-default.mjs`: Default non-verbose mode (warn/error only)
  - `examples/logging-verbose.mjs`: Verbose mode with full debug visibility
  - `examples/logging-custom-logger.mjs`: Custom logger integration (Winston, Pino, etc.)
  - `examples/logging-disabled.mjs`: Complete logging suppression
- **Documentation:**
  - `docs/ai-sdk-v5/guide.md`: Comprehensive logging configuration section
  - `docs/ai-sdk-v5/configuration.md`: Detailed `verbose` and `logger` parameter documentation
  - `examples/README.md`: Logging examples section with usage patterns

### Potentially Breaking Changes

**Who is affected:** Only users with custom `Logger` implementations (estimated <5% of users).

**What changed:** The `Logger` interface now requires 4 methods instead of 2:

- `debug(message: string): void` - NEW - for detailed execution tracing (verbose mode only)
- `info(message: string): void` - NEW - for general flow information (verbose mode only)
- `warn(message: string): void` - existing
- `error(message: string): void` - existing

**Migration for custom logger users:**

```typescript
// Before (v0.4.x) ❌
const logger = {
  warn: (msg) => myLogger.warn(msg),
  error: (msg) => myLogger.error(msg),
};

// After (v0.5.0+) ✅
const logger = {
  debug: (msg) => myLogger.debug(msg), // Add this
  info: (msg) => myLogger.info(msg), // Add this
  warn: (msg) => myLogger.warn(msg),
  error: (msg) => myLogger.error(msg),
};
```

**Most users are unaffected:**

- Users without a custom logger (using default `console`) - no changes needed
- Users with `logger: false` - no changes needed
- The default logger automatically handles all log levels

### Changed

- **Default logger now includes level tags** - All log messages are prefixed with `[DEBUG]`, `[INFO]`, `[WARN]`, or `[ERROR]` for clarity
  - May affect applications parsing console output (use custom logger or `logger: false` if needed)
- Non-verbose mode (default) only shows warn/error messages for cleaner production logs

### Technical Details

- All new settings (`verbose`, `logger`) are optional with safe defaults
- 7 new unit tests covering logger functionality (all passing)
- Comprehensive test coverage for all logging scenarios and custom logger implementations
- Supports custom logging integrations (Winston, Pino, Datadog, Sentry, etc.)

## [0.4.0] - 2025-10-06

### Added

- **Constructor-level model parameters:**
  - `reasoningEffort`: Control reasoning depth for o3, o4-mini, gpt-5, gpt-5-codex ('minimal' | 'low' | 'medium' | 'high')
  - `reasoningSummary`: Control reasoning summary detail level ('auto' | 'detailed')
    - Note: Only 'auto' and 'detailed' are supported despite API error messages claiming otherwise
  - `reasoningSummaryFormat`: Experimental format control ('none' | 'experimental')
  - `modelVerbosity`: GPT-5 family output length control ('low' | 'medium' | 'high')
- **Advanced Codex features:**
  - `profile`: Load config profile from `~/.codex/config.toml` (`--profile <name>`)
  - `oss`: Use OSS provider (`--oss`)
  - `webSearch`: Enable web search tool (`-c tools.web_search=true`)
- **Generic config overrides:**
  - `configOverrides`: Ultimate flexibility - set ANY Codex CLI config value via `-c key=value`
  - Plain objects flattened recursively to dotted keys (e.g., `{sandbox_workspace_write: {network_access: true}}` → `-c sandbox_workspace_write.network_access=true`)
  - Arrays serialized to JSON strings
  - Enables future Codex features without provider updates
- **Per-call parameter overrides:**
  - `providerOptions['codex-cli']` support with `CodexCliProviderOptions` interface
  - Override `reasoningEffort`, `reasoningSummary`, `reasoningSummaryFormat` per request
  - `textVerbosity` (AI SDK naming convention) maps to internal `modelVerbosity`
  - Per-call `configOverrides` merge with constructor settings (per-call values take precedence)
  - Settings precedence: `providerOptions` > constructor settings > Codex CLI defaults
- **Type exports:**
  - `ReasoningEffort`, `ReasoningSummary`, `ReasoningSummaryFormat`, `ModelVerbosity`
  - `CodexCliProviderOptions` for per-call override typing
- **Documentation:**
  - README section: "Model Parameters & Advanced Options (v0.4.0+)"
  - README section: "Per-call overrides via providerOptions (v0.4.0+)"
  - `docs/ai-sdk-v5/configuration.md`: Comprehensive parameter descriptions with CLI flag mappings
  - `docs/ai-sdk-v5/limitations.md`: Model parameter validation quirks documented
- **Examples:**
  - `examples/advanced-settings.mjs`: Demonstrates constructor-level parameters and advanced features
  - `examples/provider-options.mjs`: Demonstrates per-call override patterns

### Changed

- Extended `CodexCliSettings` interface with 8 new optional properties
- `buildArgs()` method updated to accept merged settings parameter
- `doGenerate()` and `doStream()` now parse provider options and merge with constructor settings
- Validation schema extended to validate new parameters and reject invalid `reasoningSummary` values

### Fixed

- Incorrect `reasoningSummary` type that included invalid 'concise' and 'none' values
- Misleading documentation suggesting 'concise' and 'none' work (they don't)
- False limitation warning about reasoning + webSearch combination (was caused by invalid parameter values)

### Technical Details

- Zero breaking changes - all new parameters are optional
- Full backward compatibility with v0.3.0
- 28 tests passing (17 language model tests including 4 new provider options tests)
- Follows AI SDK v5 standard pattern for provider options (consistent with @ai-sdk/openai)
- Zod schema validation with `.strict()` mode to catch invalid properties

## [0.3.0] - 2025-10-03

### Added

- **Comprehensive tool streaming support** - Real-time monitoring of Codex CLI's autonomous tool execution
  - Tool invocation events (`tool-input-start`, `tool-input-delta`, `tool-input-end`)
  - Tool call events with `providerExecuted: true` (Codex executes tools autonomously)
  - Tool result events with complete output payloads
  - Support for all Codex tool types: `exec`, `patch`, `web_search`, `mcp_tool_call`
- Turn-level usage tracking via `turn.completed` events (requires Codex CLI >= 0.44.0)
- New examples:
  - `streaming-tool-calls.mjs` - Basic tool streaming demonstration
  - `streaming-multiple-tools.mjs` - Complex multi-tool workflows with result tracking
- Comprehensive tool streaming documentation in `examples/README.md`

### Fixed

- **Empty schema handling** - No longer adds `additionalProperties: false` to empty schemas (e.g., from `z.any()`)
- **Text event sequence** - Proper emission of `text-start` before `text-delta` events
- **Stream timing race condition** - Use `setImmediate` to ensure all buffered stdout events process before stream finishes

### Changed

- Updated `@openai/codex` optional dependency from `*` to `^0.44.0` for usage tracking support
- Test fixtures updated to match actual Codex CLI event format (`thread.started` vs `session.created`)

### Limitations

- **No real-time output streaming yet** - Tool outputs delivered in final `tool-result` event via `aggregatedOutput` field, not as incremental deltas. Requires Codex CLI to add output-delta events to experimental JSON format.

## [0.2.0] - 2025-09-30

### Breaking Changes

- **Switched to `--experimental-json` exclusively** (removed deprecated `--json` flag)
- **Native `--output-schema` support for all JSON generation** (removed prompt engineering)
  - When using `generateObject`, the provider now writes the JSON schema to a temp file and passes it via `--output-schema` flag
  - The Codex CLI sends the schema to OpenAI's Responses API with `strict: true`, enforcing JSON at the model level
  - No more manual JSON instructions injected into prompts
- **Removed `extract-json.ts` module** - JSON output is now API-guaranteed to be valid
- **Simplified `mapMessagesToPrompt`** - removed `mode` and `jsonSchema` parameters
- **New event format from experimental JSON output** - event structure changed from old `--json` format

### Added

- Native JSON Schema enforcement via Codex CLI `--output-schema` flag
- Better usage tracking from `turn.completed` events (experimental JSON format)
- Support for `session.created`, `turn.completed`, and `item.completed` event types
- Automatic cleanup of temp schema files after request completion
- New example: `generate-object-native-schema.mjs` demonstrating native schema capabilities
- New example: `experimental-json-events.mjs` showcasing new event format
- New example: `migration-guide-example.mjs` with before/after comparison
- Migration guide: `docs/ai-sdk-v5/migration-0.2.md`

### Improved

- **Token efficiency**: Eliminates 100-200 tokens per JSON request (no prompt engineering overhead)
- **Reliability**: API-level schema enforcement with strict mode > prompt engineering
- **Simpler codebase**: Removed brittle JSON extraction logic and legacy code paths
- **Better event parsing**: Structured experimental JSON format with proper usage tracking

### Removed

- Prompt engineering for JSON mode (previously injected verbose JSON instructions)
- Legacy `--json` flag support (replaced by `--experimental-json`)
- `extract-json.ts` module (no longer needed with native schema)
- `PromptMode` type from `message-mapper.ts`
- Backward compatibility with old event format

## [0.1.0] - 2025-08-19

### Added

- Initial release with AI SDK v5 support
- Support for `generateText`, `streamText`, and `generateObject`
- ChatGPT OAuth authentication via `codex login`
- Configurable approval and sandbox modes
- Examples for basic usage, streaming, and object generation
