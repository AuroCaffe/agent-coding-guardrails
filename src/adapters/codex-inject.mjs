#!/usr/bin/env node
import { evaluateInject, loadConfig, readStdinSync } from '../core.mjs';

function main() {
  const raw = readStdinSync();
  if (!raw.trim()) return;
  const input = JSON.parse(raw);
  if (input.hook_event_name && input.hook_event_name !== 'UserPromptSubmit') return;

  const config = loadConfig();
  if (!config) return;

  const { injectedText } = evaluateInject({
    host: 'codex',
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
        hookEventName: 'UserPromptSubmit',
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
