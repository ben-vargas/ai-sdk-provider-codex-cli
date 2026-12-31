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

  const result = await generateText({
    model,
    prompt: 'Reply with one short sentence about automated testing.',
  });

  console.log('Text:', result.text.trim());
  console.log('Usage:', {
    inputTokens: result.usage?.inputTokens ?? 0,
    outputTokens: result.usage?.outputTokens ?? 0,
    totalTokens: result.usage?.totalTokens ?? 0,
  });

  const metadata = result.finalStep.providerMetadata?.['codex-app-server'] ?? {};
  console.log('Provider metadata keys:', Object.keys(metadata));
  console.log('Usage metadata example complete.');
} finally {
  await appServer.close();
}
