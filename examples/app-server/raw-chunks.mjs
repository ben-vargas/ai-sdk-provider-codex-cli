import { streamText } from 'ai';
import { createCodexAppServer } from 'ai-sdk-provider-codex-cli';

const appServer = createCodexAppServer({
  defaultSettings: { minCodexVersion: '0.180.0', idleTimeoutMs: 30000 },
});

try {
  const model = appServer('gpt-6.2-sol', {
    effort: 'medium',
    includeRawChunks: true,
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'workspaceWrite' },
  });

  const result = streamText({
    model,
    include: { rawChunks: true },
    prompt: 'Give a short two-sentence summary of why tests matter.',
  });

  let text = '';
  let rawChunkCount = 0;

  for await (const part of result.stream) {
    if (part.type === 'text-delta') {
      text += part.text ?? part.delta ?? '';
    }

    if (part.type === 'raw') {
      rawChunkCount += 1;
    }
  }

  console.log('Text:', text.trim());
  console.log('Raw chunk count:', rawChunkCount);
  console.log('Raw chunks example complete.');
} finally {
  await appServer.close();
}
