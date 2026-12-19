import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearGitLocalEnv, evaluateInject, evaluateStop, loadConfig } from '../src/core.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = loadConfig(path.join(root, 'guardrails.config.example.json'));
const frontend = config.profiles.find((profile) => profile.id === 'frontend');
frontend.cardPath = path.join(root, 'presets', 'typescript-frontend.md');
config.profiles = [frontend];

clearGitLocalEnv();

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
  const restored = evaluateInject({ ...session, nativeCompact: true });
  assert.ok(restored.isCompactedReinject);
  assert.match(restored.injectedText, /Never introduce `as any`/);
  assert.equal(evaluateInject({ ...session, prompt: 'Continue' }).injectedText, '');
  console.log('[RESTORED] After compaction, before the next user prompt');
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

  const envFile = path.join(cwd, '.env');
  fs.writeFileSync(envFile, 'DEMO=true\n');
  execFileSync('git', ['add', '--force', '--', '.env'], { cwd });
  console.log('\n[STAGED] .env and src/user.ts in the temporary repo');
  const stagedEnv = evaluateStop(session);
  assert.ok(stagedEnv.shouldBlock);
  assert.match(stagedEnv.reason, /\[Common\].*: \.env$/m);
  console.log('[BLOCK]', stagedEnv.reason);

  execFileSync('git', ['rm', '--cached', '--', '.env'], { cwd });
  assert.equal(fs.readFileSync(envFile, 'utf8').trim(), 'DEMO=true');
  const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd, encoding: 'utf8' });
  assert.equal(staged.trim(), 'src/user.ts');
  assert.equal(evaluateStop(session).shouldBlock, false);
  console.log('[PASS] The demo unstaged .env. The file is still local and src/user.ts is still staged.');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
