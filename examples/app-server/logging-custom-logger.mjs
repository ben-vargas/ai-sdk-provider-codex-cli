/**
 * Custom Logger Example
 *
 * Run: node examples/app-server/logging-custom-logger.mjs
 *
 * This example demonstrates how to integrate a custom logger with Codex CLI provider.
 * This is useful when you want to:
 * - Route logs to an external logging service
 * - Format logs in a specific way
 * - Filter or transform log messages
 * - Integrate with existing logging infrastructure
 *
 * Expected output:
 * - Custom prefixed log messages (for example, "[CUSTOM-INFO]")
 * - Provider/app-server diagnostics routed through your logger
 * - Full control over log formatting and routing
 */

import { streamText } from 'ai';
import { createCodexAppServer } from 'ai-sdk-provider-codex-cli';

const appServer = createCodexAppServer({
  defaultSettings: { minCodexVersion: '0.180.0', idleTimeoutMs: 30000 },
});

try {
  // Custom logger that prefixes each level and adds timestamps
  const customLogger = {
    debug: (message) => {
      const timestamp = new Date().toISOString();
      console.log(`[CUSTOM-DEBUG] ${timestamp} - ${message}`);
    },
    info: (message) => {
      const timestamp = new Date().toISOString();
      console.log(`[CUSTOM-INFO] ${timestamp} - ${message}`);
    },
    warn: (message) => {
      const timestamp = new Date().toISOString();
      console.warn(`[CUSTOM-WARN] ${timestamp} - ${message}`);
    },
    error: (message) => {
      const timestamp = new Date().toISOString();
      console.error(`[CUSTOM-ERROR] ${timestamp} - ${message}`);
    },
  };

  async function main() {
    console.log('=== Custom Logger Example ===\n');
    console.log('This example shows how to integrate your own logging system.');
    console.log('Provider logs will be prefixed with [CUSTOM-*] and include timestamps.\n');

    try {
      // Use a custom logger with verbose mode enabled.
      const result = streamText({
        model: appServer('gpt-6.2-sol', {
          effort: 'medium',
          approvalPolicy: 'on-request',
          sandboxPolicy: { type: 'workspaceWrite' },
          verbose: true, // Enable verbose logging to see debug/info
          logger: customLogger, // Use our custom logger
        }),
        prompt: 'Say hello in 5 words',
      });

      // Stream the response
      console.log('\nResponse:');
      for await (const textPart of result.textStream) {
        process.stdout.write(textPart);
      }
      console.log('\n');

      // Get usage info
      const usage = await result.usage;
      console.log('Token usage:', usage);

      console.log('\n Custom logger successfully integrated!');
      console.log('  Provider logs above use custom prefixes and timestamps');
      console.log('  You can route these to any logging service (Datadog, Sentry, etc.)');
    } catch (error) {
      console.error('Error:', error);
      console.log('\n Troubleshooting:');
      console.log('1. Install Codex CLI: npm install -g @openai/codex');
      console.log('2. Authenticate: codex login (or set OPENAI_API_KEY)');
      console.log('3. Run check-cli.mjs to verify setup');
    }
  }

  await main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

  // Example: Integration with popular logging libraries
  console.log('\n Integration Examples:\n');
  console.log('// Winston integration:');
  console.log('const logger = {');
  console.log('  debug: (msg) => winston.debug(msg),');
  console.log('  info: (msg) => winston.info(msg),');
  console.log('  warn: (msg) => winston.warn(msg),');
  console.log('  error: (msg) => winston.error(msg),');
  console.log('};\n');

  console.log('// Pino integration:');
  console.log('const logger = {');
  console.log('  debug: (msg) => pino.debug(msg),');
  console.log('  info: (msg) => pino.info(msg),');
  console.log('  warn: (msg) => pino.warn(msg),');
  console.log('  error: (msg) => pino.error(msg),');
  console.log('};\n');
} finally {
  await appServer.close();
}
