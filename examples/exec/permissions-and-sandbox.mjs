#!/usr/bin/env node

/**
 * Permissions & Sandbox Modes (Codex CLI)
 *
 * Shows how to switch approval and sandbox policies. This example avoids
 * running any real commands; it just demonstrates configuration toggles.
 */

import { generateText } from 'ai';
import { codexExec } from 'ai-sdk-provider-codex-cli';

async function run(label, settings) {
  const model = codexExec('gpt-6.2-sol', {
    reasoningEffort: 'medium',
    allowNpx: true,
    skipGitRepoCheck: true,
    color: 'never',
    ...settings,
  });
  const { text } = await generateText({ model, prompt: `Say the mode label: ${label}.` });
  console.log(`[${label}]`, text);
}

await run('never + workspace-write (default)', {
  approvalMode: 'never',
  sandboxMode: 'workspace-write',
});
await run('never + read-only', {
  approvalMode: 'never',
  sandboxMode: 'read-only',
});
// Nobody can answer a prompt here. On eligible OpenAI sessions, Codex CLI >= 0.180
// sends the requests to an automatic reviewer that can approve commands outside
// the sandbox; otherwise `codex exec` rejects them.
await run('on-request + workspace-write', {
  approvalMode: 'on-request',
  sandboxMode: 'workspace-write',
});
// Deprecated: Codex CLI 0.147 removed `codex exec --full-auto`; the flag now
// means the defaults above (a deprecation warning is logged).
await run('full-auto (deprecated alias of the defaults)', { fullAuto: true });
await run('dangerously-bypass', { dangerouslyBypassApprovalsAndSandbox: true });

console.log('Note: These modes affect how Codex would execute tools/commands if needed.');
