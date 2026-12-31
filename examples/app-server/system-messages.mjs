#!/usr/bin/env node

import { generateText } from 'ai';
import { createCodexAppServer } from 'ai-sdk-provider-codex-cli';

const appServer = createCodexAppServer({
  defaultSettings: { minCodexVersion: '0.180.0', idleTimeoutMs: 30000 },
});

try {
  const model = appServer('gpt-6.2-sol', {
    effort: 'medium',
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'workspaceWrite' },
  });

  const { text } = await generateText({
    model,
    instructions: 'You are a terse assistant. Always reply in exactly 3 words.',
    prompt: 'Describe TypeScript in a nutshell.',
  });
  console.log('System-influenced reply:', text);
} finally {
  await appServer.close();
}
