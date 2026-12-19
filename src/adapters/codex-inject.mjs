#!/usr/bin/env node
import { evaluateInject, loadConfig, readStdinSync } from '../core.mjs';

function main() {
  const raw = readStdinSync();
  if (!raw.trim()) return;
  const input = JSON.parse(raw);
  const eventName = input.hook_event_name || 'UserPromptSubmit';
  const nativeCompact = eventName === 'SessionStart' && input.source === 'compact';
  if (eventName !== 'UserPromptSubmit' && !(nativeCompact && input.session_id)) return;

  const config = loadConfig();
  if (!config) return;

  const { injectedText } = evaluateInject({
    host: 'codex',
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
}

try {
  main();
} catch {
  // Fail-open: never break the host session
  process.exit(0);
}
