import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateInject, evaluateStop, loadConfig } from '../src/core.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = loadConfig(path.join(root, 'guardrails.config.example.json'));
const frontend = config.profiles.find((profile) => profile.id === 'frontend');
frontend.cardPath = path.join(root, 'presets', 'typescript-frontend.md');
config.profiles = [frontend];

// A Git hook may pass its own repository and index to child processes.
const localVars = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
for (const key of localVars.trim().split('\n')) delete process.env[key];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-demo-'));
try {
  const cwd = path.join(tmp, 'web-app');
  const transcriptPath = path.join(tmp, 'session.jsonl');
  const session = { host: 'codex', cwd, transcriptPath, stateDir: path.join(tmp, 'state'), config };
  const rule = path.join(cwd, '.agents', 'rules', 'typescript.md');
  fs.mkdirSync(path.dirname(rule), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'src'));
  execFileSync('git', ['init', '-q'], { cwd });

  fs.writeFileSync(rule, 'Keep the declared User type. Avoid casts to any.\n');
  const read = { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: `cat ${rule}` } };
  fs.writeFileSync(transcriptPath, JSON.stringify(read) + '\n');
  evaluateInject({ ...session, prompt: 'Fix the frontend user label' });
  fs.appendFileSync(transcriptPath, '{"type":"compacted"}\n');
  const restored = evaluateInject({ ...session, prompt: 'Continue' });
  assert.ok(restored.isCompactedReinject);
  assert.match(restored.injectedText, /Never introduce `as any`/);
  console.log('[RESTORED] After compaction and "Continue"');
  console.log(restored.injectedText.split('\n').filter((line) => /as any|typescript\.md/.test(line)).join('\n'));

  function stageLabel(expression) {
    const code = `type User = { name: string }\nexport function label(user: User) {\n  return ${expression}\n}\n`;
    fs.writeFileSync(path.join(cwd, 'src', 'user.ts'), code);
    execFileSync('git', ['add', 'src/user.ts'], { cwd });
    console.log(`\n+ return ${expression}`);
  }

  stageLabel('(user as any).name.trim()');
  const blocked = evaluateStop(session);
  assert.ok(blocked.shouldBlock);
  assert.ok(blocked.reason.includes('src/user.ts:3'));
  console.log('[BLOCK]', blocked.reason);

  stageLabel('user.name.trim()');
  assert.equal(evaluateStop(session).shouldBlock, false);
  console.log('[PASS] The corrected diff triggered no block.');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
