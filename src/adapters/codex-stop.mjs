#!/usr/bin/env node
import { evaluateStop, loadConfig, readStdinSync } from '../core.mjs';

function main() {
  const raw = readStdinSync();
  if (!raw.trim()) return;
  const input = JSON.parse(raw);

  const config = loadConfig();
  if (!config) return;

  const { shouldBlock, reason } = evaluateStop({
    host: 'codex',
    sessionId: input.session_id,
    cwd: typeof input.cwd === 'string' ? input.cwd : '',
    transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : '',
    continuationActive: input.stop_hook_active === true,
    config,
  });

  if (!shouldBlock) return;
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

try {
  main();
} catch {
  // Fail-open: never break the host session
  process.exit(0);
}
