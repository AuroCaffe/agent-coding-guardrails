#!/usr/bin/env node
import { evaluateInject, evaluateStop, loadConfig, readStdinSync } from '../core.mjs';

function main() {
  const raw = readStdinSync();
  if (!raw.trim()) return;
  const input = JSON.parse(raw);
  const config = loadConfig();
  if (!config) return;

  const eventName = input.hook_event_name || '';

  const nativeCompact = eventName === 'SessionStart' && input.source === 'compact';
  if (eventName === 'UserPromptSubmit' || (nativeCompact && input.session_id)) {
    const { injectedText } = evaluateInject({
      host: 'claude',
      nativeCompact,
      sessionId: input.session_id,
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      prompt: typeof input.prompt === 'string' ? input.prompt : '',
      transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : '',
      config,
    });
    if (!injectedText) return;
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: eventName,
          additionalContext: injectedText,
        },
      })
    );
    return;
  }

  if (eventName === 'Stop') {
    const { shouldBlock, reason } = evaluateStop({
      host: 'claude',
      sessionId: input.session_id,
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : '',
      continuationActive: input.stop_hook_active === true,
      config,
    });
    if (!shouldBlock) return;
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  }
}

try {
  main();
} catch {
  // Fail-open: never break the host session
  process.exit(0);
}
