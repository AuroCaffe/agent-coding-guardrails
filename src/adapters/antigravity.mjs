#!/usr/bin/env node
import { evaluateInject, evaluateStop, loadConfig, readStdinSync } from '../core.mjs';

function main() {
  const raw = readStdinSync();
  if (!raw.trim()) {
    process.stdout.write('{}');
    return;
  }
  const input = JSON.parse(raw);
  const config = loadConfig();
  if (!config) {
    process.stdout.write('{}');
    return;
  }

  if (input.hookEventName === 'PreInvocation') {
    const { injectedText } = evaluateInject({
      host: 'antigravity',
      sessionId: input.conversationId,
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : [],
      prompt: typeof input.lastUserInput === 'string' ? input.lastUserInput : '',
      transcriptPath: typeof input.transcriptPath === 'string' ? input.transcriptPath : '',
      config,
    });
    if (!injectedText) {
      process.stdout.write('{}');
      return;
    }
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: injectedText,
            },
          },
        ],
      })
    );
    return;
  }

  if (input.hookEventName === 'Stop') {
    const { shouldBlock, reason } = evaluateStop({
      host: 'antigravity',
      sessionId: input.conversationId,
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : [],
      transcriptPath: typeof input.transcriptPath === 'string' ? input.transcriptPath : '',
      continuationActive: input.continuationActive === true,
      terminationReason: typeof input.terminationReason === 'string' ? input.terminationReason : '',
      config,
    });
    if (!shouldBlock) {
      process.stdout.write('{}');
      return;
    }
    process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
    return;
  }

  process.stdout.write('{}');
}

try {
  main();
} catch {
  // Fail-open: never break the host session
  process.stdout.write('{}');
}
