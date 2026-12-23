import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  expandHome,
  extractAbsolutePaths,
  extractReadRulePaths,
  loadConfig,
  readTranscriptInfo,
  resolveStateDir,
  toPosixPath,
} from '../src/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;

const CODEX_INJECT = path.join(REPO_ROOT, 'src', 'adapters', 'codex-inject.mjs');
const CODEX_STOP = path.join(REPO_ROOT, 'src', 'adapters', 'codex-stop.mjs');
const AGY_ADAPTER = path.join(REPO_ROOT, 'src', 'adapters', 'antigravity.mjs');
const CLAUDE_ADAPTER = path.join(REPO_ROOT, 'src', 'adapters', 'claude-code.mjs');
const INSTALLER = path.join(REPO_ROOT, 'src', 'install.mjs');

function runAdapter(script, payload, envExtra = {}) {
  return execFileSync(NODE, [script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
  });
}

function createFixtureEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-test-'));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(homeDir, '.config', 'agent-coding-guardrails');
  const cardsDir = path.join(configDir, 'cards');
  fs.mkdirSync(cardsDir, { recursive: true });

  const feCard = path.join(cardsDir, 'fe.md');
  const phpCard = path.join(cardsDir, 'php.md');
  fs.writeFileSync(feCard, '# FE Guardrails Card\n- Never use `as any`.\n');
  fs.writeFileSync(phpCard, '# PHP Guardrails Card\n- Stay compatible with PHP 7.2.\n');

  const feRepo = path.join(root, 'my-frontend-app');
  const phpRepo = path.join(root, 'legacy-php-api');
  fs.mkdirSync(path.join(feRepo, '.agents', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(phpRepo, 'src'), { recursive: true });

  const feRuleFile = path.join(feRepo, '.agents', 'rules', 'coding.md');
  fs.writeFileSync(feRuleFile, '# Detailed Frontend Rules\n');

  for (const repo of [feRepo, phpRepo]) {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), '# init\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  }

  const configPath = path.join(configDir, 'config.json');
  const config = {
    version: 1,
    maxRuleIndexItems: 8,
    recentCommitWindowSec: 900,
    profiles: [
      {
        id: 'frontend',
        label: 'Frontend',
        cardPath: feCard,
        repoPathPattern: 'my-frontend-app',
        promptPattern: '(frontend|前端|\\.ts\\b|组件)',
        rulePathPatterns: ['/\\.agents/rules/[A-Za-z0-9._/-]+\\.md$'],
        stopChecks: {
          forbiddenFilePatterns: [
            { pattern: '(?:^|/)locales/.*all\\.json$', message: 'Do not hand-edit locale bundle' },
          ],
          addedLineRules: [
            { filePattern: '\\.(?:ts|tsx|vue)$', skipTests: true, pattern: '\\bas\\s+any\\b', message: 'No `as any`' },
          ],
        },
      },
      {
        id: 'backend-php',
        label: 'Backend PHP',
        cardPath: phpCard,
        repoPathPattern: 'legacy-php-api',
        promptPattern: '(backend|后端|\\.php\\b)',
        rulePathPatterns: ['/\\.agents/rules/[A-Za-z0-9._/-]+\\.md$'],
        stopChecks: {
          forbiddenStagedPatterns: [
            { pattern: '^\\.env$', message: 'Never stage .env' },
          ],
          addedLineRules: [
            {
              filePattern: '\\.php$',
              stripStrings: true,
              pattern: '\\?->|\\bfn\\s*\\(',
              message: 'Incompatible PHP syntax',
            },
          ],
          runPhpLint: false,
        },
      },
    ],
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  return {
    root,
    homeDir,
    configPath,
    feRepo,
    phpRepo,
    feRuleFile,
    env: { HOME: homeDir, USERPROFILE: homeDir, AGENT_GUARDRAILS_CONFIG: configPath },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('A root marker enables injection and Stop from a subdirectory without a path match', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const config = loadConfig(fx.configPath);
  const frontend = config.profiles[0];
  frontend.repoPathPattern = '/other-project$';
  frontend.detectFiles = ['missing.json', 'tsconfig.json'];
  frontend.requiredFiles = ['team-rules.md'];
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend] }));

  const cwd = path.join(fx.feRepo, 'src');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'app.ts'), 'export const result = value as any;\n');
  execFileSync('git', ['add', 'app.ts'], { cwd });
  const payload = { cwd, session_id: 'markers', prompt: 'fix bug' };
  assert.equal(runAdapter(CODEX_INJECT, payload, fx.env), '');
  assert.equal(runAdapter(CODEX_STOP, payload, fx.env), '');

  fs.writeFileSync(path.join(fx.feRepo, 'tsconfig.json'), '{}');
  const context = JSON.parse(runAdapter(CODEX_INJECT, payload, fx.env)).hookSpecificOutput.additionalContext;
  assert.match(context, /FE Guardrails Card/);
  assert.match(context, /team-rules\.md/);
  assert.equal(runAdapter(CODEX_INJECT, payload, fx.env), '');
  const stop = JSON.parse(runAdapter(CODEX_STOP, payload, fx.env));
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /src\/app\.ts:1/);
});

test('A fallback covers unmatched Git roots only and preserves the Antigravity intent gate', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const [frontend, fallback] = loadConfig(fx.configPath).profiles;
  delete fallback.repoPathPattern;
  fallback.fallback = true;
  fallback.stopChecks = { forbiddenStagedPatterns: [{ pattern: 'README', message: 'Fallback hit' }] };
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [fallback, frontend] }));

  for (const repo of [fx.feRepo, fx.phpRepo]) {
    fs.appendFileSync(path.join(repo, 'README.md'), 'change\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
  }
  const payload = { cwd: fx.phpRepo, session_id: 'fallback', prompt: 'fix bug' };
  assert.match(runAdapter(CODEX_INJECT, payload, fx.env), /PHP Guardrails Card/);
  assert.match(runAdapter(CODEX_STOP, payload, fx.env), /Fallback hit/);
  const known = { ...payload, cwd: fx.feRepo, session_id: 'known' };
  const context = runAdapter(CODEX_INJECT, known, fx.env);
  assert.match(context, /FE Guardrails Card/);
  assert.doesNotMatch(context, /PHP Guardrails Card/);
  assert.equal(runAdapter(CODEX_STOP, known, fx.env), '');
  assert.equal(runAdapter(CODEX_INJECT, { ...payload, cwd: fx.homeDir, session_id: 'outside' }, fx.env), '');
  const agy = { hookEventName: 'PreInvocation', conversationId: 'agy', workspacePaths: [fx.phpRepo] };
  assert.deepEqual(JSON.parse(runAdapter(AGY_ADAPTER, { ...agy, lastUserInput: 'hello' }, fx.env)), {});
  assert.match(runAdapter(AGY_ADAPTER, { ...agy, lastUserInput: 'fix bug' }, fx.env), /PHP Guardrails Card/);
});

test('profiles.d loads user profiles in order, keeps inline IDs and resolves cards from the config directory', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const dir = path.join(path.dirname(fx.configPath), 'profiles.d');
  fs.mkdirSync(dir);
  const profile = { id: 'extra', cardPath: 'cards/php.md', detectFiles: ['README.md'] };
  const more = { profiles: [{ ...profile, id: 'frontend' }, { ...profile, id: 'last' }] };
  fs.writeFileSync(path.join(dir, '20-more.json'), JSON.stringify(more));
  fs.writeFileSync(path.join(dir, '10-extra.json'), JSON.stringify(profile));
  fs.writeFileSync(path.join(dir, '15-invalid.json'), '{');
  fs.writeFileSync(path.join(dir, '.disabled.json'), JSON.stringify({ ...profile, id: 'hidden' }));
  const loaded = loadConfig(fx.configPath, undefined, fx.homeDir);
  assert.deepEqual(loaded.profiles.map((p) => p.id), ['frontend', 'backend-php', 'extra', 'last']);
  const context = runAdapter(CODEX_INJECT, { cwd: fx.feRepo, session_id: 'extra' }, fx.env);
  assert.match(context, /FE Guardrails Card/);
  assert.match(context, /PHP Guardrails Card/);
  const doctor = execFileSync(NODE, [INSTALLER, '--doctor', '--home', fx.homeDir], {
    encoding: 'utf8', env: { ...process.env, AGENT_GUARDRAILS_CONFIG: '' },
  });
  assert.match(doctor, /Profile \[extra\].*php\.md -> OK/);
  assert.match(doctor, /15-invalid\.json/);
  assert.match(doctor, /duplicate profile \[frontend\]/);
});

test('Invalid markers and malformed extra rules cannot disable valid checks', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const dir = path.join(path.dirname(fx.configPath), 'profiles.d');
  fs.mkdirSync(dir);
  const [profile] = loadConfig(fx.configPath).profiles;
  delete profile.repoPathPattern;
  delete profile.promptPattern;
  fs.writeFileSync(path.join(fx.root, 'outside.json'), '{}');
  profile.detectFiles = ['../outside.json', '..\\outside.json', fx.feRuleFile, '.agents', null];
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [] }));
  const extra = path.join(dir, 'frontend.json');
  fs.writeFileSync(extra, JSON.stringify(profile));
  const input = { cwd: fx.feRepo, session_id: 'markers', hook_event_name: 'UserPromptSubmit', prompt: 'fix bug' };
  assert.equal(runAdapter(CLAUDE_ADAPTER, input, fx.env), '');

  profile.detectFiles = ['.agents/rules/coding.md'];
  fs.writeFileSync(extra, JSON.stringify(profile));
  const bad = { ...profile, id: 'broken', stopChecks: { addedLineRules: [null] } };
  fs.writeFileSync(path.join(dir, 'broken.json'), JSON.stringify(bad));
  assert.match(runAdapter(CLAUDE_ADAPTER, input, fx.env), /FE Guardrails Card/);
  fs.writeFileSync(path.join(fx.feRepo, 'bad.ts'), 'const x = value as any;\n');
  execFileSync('git', ['add', 'bad.ts'], { cwd: fx.feRepo });
  const result = runAdapter(CLAUDE_ADAPTER, { ...input, hook_event_name: 'Stop' }, fx.env);
  assert.match(JSON.parse(result).reason, /bad\.ts:1/);
});

test('A custom config opts into a profiles directory and resolves cards from the config directory', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const config = path.join(fx.feRepo, 'guardrails.config.local.json');
  const dir = path.join(fx.feRepo, 'profiles.d');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    id: 'team', cardPath: '.agents/rules/coding.md', detectFiles: ['README.md'],
  }));
  const env = { ...fx.env, AGENT_GUARDRAILS_CONFIG: config };
  fs.writeFileSync(config, JSON.stringify({ profiles: [] }));
  const input = { cwd: fx.feRepo, prompt: 'fix bug' };
  assert.equal(runAdapter(CODEX_INJECT, input, env), '');
  assert.deepEqual(loadConfig(config).profiles, []);

  const shared = path.join(fx.feRepo, 'shared-profiles');
  fs.renameSync(dir, shared);
  for (const profilesDir of ['shared-profiles', shared]) {
    fs.writeFileSync(config, JSON.stringify({ profiles: [], profilesDir }));
    assert.match(runAdapter(CODEX_INJECT, { ...input, session_id: profilesDir }, env), /Detailed Frontend Rules/);
  }
});

test('Invalid drop-in regexes do not claim IDs, broaden checks or suppress fallback', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const dir = path.join(path.dirname(fx.configPath), 'profiles.d');
  fs.mkdirSync(dir);
  const [frontend, fallback] = loadConfig(fx.configPath).profiles;
  fallback.fallback = true;
  fallback.stopChecks = { forbiddenStagedPatterns: [{ pattern: 'README', message: 'Fallback hit' }] };
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [fallback] }));
  const invalid = [
    { repoPathPattern: '[' },
    { promptPattern: '[' },
    { rulePathPatterns: ['['] },
    { stopChecks: { forbiddenStagedPatterns: [{ pattern: '[' }] } },
    { stopChecks: { forbiddenFilePatterns: [{ pattern: '[' }] } },
    ...['filePattern', 'repoFilterPattern', 'pattern'].map((key) => ({
      stopChecks: { addedLineRules: [{ pattern: 'as any', [key]: '[' }] },
    })),
  ].map((item, i) => ({ ...frontend, id: i ? 'bad-' + i : frontend.id, detectFiles: ['README.md'], ...item }));
  fs.writeFileSync(path.join(dir, '10-invalid.json'), JSON.stringify({ profiles: invalid }));
  fs.writeFileSync(path.join(dir, '20-valid.json'), JSON.stringify(frontend));
  const doctor = execFileSync(NODE, [INSTALLER, '--doctor'], { encoding: 'utf8', env: { ...process.env, ...fx.env } });
  const fields = ['repoPathPattern', 'promptPattern', 'rulePathPatterns', 'forbiddenStagedPatterns', 'forbiddenFilePatterns'];
  for (const key of [...fields, 'filePattern', 'repoFilterPattern', 'pattern']) {
    assert.match(doctor, new RegExp('10-invalid\\.json.*\\b' + key + '\\b'));
  }
  assert.deepEqual(loadConfig(fx.configPath, undefined, fx.homeDir).profiles, [fallback, frontend]);
  fs.appendFileSync(path.join(fx.phpRepo, 'README.md'), 'Avoid as any\n');
  execFileSync('git', ['add', 'README.md'], { cwd: fx.phpRepo });
  const stop = JSON.parse(runAdapter(CODEX_STOP, { cwd: fx.phpRepo }, fx.env));
  assert.match(stop.reason, /Fallback hit/);
  assert.doesNotMatch(stop.reason, /README\.md:2/);
});

test('Stop applies fallback to another repo only when an edit targets that repo', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const [frontend] = loadConfig(fx.configPath).profiles;
  const globalStopChecks = { forbiddenStagedPatterns: [{ pattern: 'README', message: 'Staged README' }] };
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend, { id: 'general', fallback: true }], globalStopChecks }));
  const file = path.join(fx.phpRepo, 'README.md');
  fs.appendFileSync(file, 'change\n');
  execFileSync('git', ['add', 'README.md'], { cwd: fx.phpRepo });
  const transcript = path.join(fx.root, 'codex.jsonl');
  const input = { cwd: fx.feRepo, transcript_path: transcript };
  const read = { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'cat ' + file }) };
  fs.writeFileSync(transcript, JSON.stringify({ payload: read }) + '\n');
  assert.equal(runAdapter(CODEX_STOP, input, fx.env), '');
  const local = path.join(fx.feRepo, 'README.md');
  const patch = { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: ' + local + '\n@@\n+See ' + file };
  fs.appendFileSync(transcript, JSON.stringify({ payload: patch }) + '\n');
  assert.equal(runAdapter(CODEX_STOP, input, fx.env), '');
  const edit = { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: ' + file };
  fs.appendFileSync(transcript, JSON.stringify({ payload: edit }) + '\n');
  assert.match(runAdapter(CODEX_STOP, input, fx.env), /Staged README/);

  const content = [
    { type: 'tool_use', name: 'Read', input: { file_path: file } },
    { type: 'tool_use', name: 'Edit', input: { file_path: local, new_string: 'See ' + file } },
  ];
  const claudeStop = { ...input, hook_event_name: 'Stop' };
  fs.writeFileSync(transcript, JSON.stringify({ message: { content } }));
  assert.equal(runAdapter(CLAUDE_ADAPTER, claudeStop, fx.env), '');
  content[1].input.file_path = file;
  fs.writeFileSync(transcript, JSON.stringify({ message: { content } }));
  assert.match(runAdapter(CLAUDE_ADAPTER, claudeStop, fx.env), /Staged README/);

  const checksExternal = (session_id, args) => {
    const payload = { type: 'function_call', name: 'exec_command', arguments: JSON.stringify(args) };
    fs.writeFileSync(transcript, JSON.stringify({ payload }));
    return runAdapter(CODEX_STOP, { ...input, session_id }, fx.env).includes('legacy-php-api');
  };
  assert.deepEqual({
    add: checksExternal('add', { cmd: 'git -C ' + fx.phpRepo + ' add README.md' }),
    workdir: checksExternal('workdir', { cmd: 'git add README.md', workdir: fx.phpRepo }),
    log: checksExternal('log', { cmd: 'git -C ' + fx.phpRepo + ' log --format="commit %H"' }),
    read: checksExternal('read', { cmd: 'cat ' + file + ' && git commit -m change' }),
  }, { add: true, workdir: true, log: false, read: false });
});

test('Antigravity filters each workspace before injection and Stop, including relative writes', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const [frontend, fallback] = loadConfig(fx.configPath).profiles;
  delete frontend.repoPathPattern;
  frontend.detectFiles = ['tsconfig.json'];
  fallback.fallback = true;
  fs.writeFileSync(path.join(fx.feRepo, 'tsconfig.json'), '{}');
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend, fallback], workspaceScopePattern: 'legacy-php-api' }));
  for (const repo of [fx.feRepo, fx.phpRepo]) {
    fs.writeFileSync(path.join(repo, 'app.ts'), 'const x = y as any;\n');
    execFileSync('git', ['add', 'app.ts'], { cwd: repo });
  }
  const transcriptPath = path.join(fx.root, 'agy.jsonl');
  const write = (file) => {
    const tool = { name: 'write_file', args: { Path: file } };
    fs.writeFileSync(transcriptPath, JSON.stringify({ tool_calls: [tool] }));
  };
  write('app.ts');
  const input = { conversationId: 'mixed', workspacePaths: [fx.feRepo, fx.phpRepo], transcriptPath };
  const prompt = { ...input, hookEventName: 'PreInvocation', lastUserInput: 'fix bug' };
  const context = runAdapter(AGY_ADAPTER, prompt, fx.env);
  assert.match(context, /PHP Guardrails Card/);
  assert.doesNotMatch(context, /FE Guardrails Card/);
  const stop = { ...input, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' };
  assert.deepEqual(JSON.parse(runAdapter(AGY_ADAPTER, stop, fx.env)), {});
  write(path.join(fx.feRepo, 'app.ts'));
  const outside = { ...stop, conversationId: 'outside', workspacePaths: [fx.phpRepo] };
  assert.deepEqual(JSON.parse(runAdapter(AGY_ADAPTER, outside, fx.env)), {});

  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend, fallback] }));
  assert.match(runAdapter(AGY_ADAPTER, outside, fx.env), /app\.ts:1/);
  write('app.ts');
  const active = { conversationId: 'single', workspacePaths: [fx.feRepo] };
  assert.match(runAdapter(AGY_ADAPTER, { ...prompt, ...active }, fx.env), /FE Guardrails Card/);
  const result = JSON.parse(runAdapter(AGY_ADAPTER, { ...stop, ...active }, fx.env));
  assert.equal(result.decision, 'continue');
  assert.match(result.reason, /app\.ts:1/);
  const outsideCwd = { ...stop, ...active, conversationId: 'non-git-cwd', cwd: fx.homeDir };
  assert.match(runAdapter(AGY_ADAPTER, outsideCwd, fx.env), /app\.ts:1/);

  const otherFile = path.join(fx.phpRepo, 'only-here.ts');
  fs.writeFileSync(otherFile, 'const ok = 1;\n');
  for (const file of [otherFile, 'only-here.ts']) {
    write(file);
    const mixed = { ...stop, conversationId: file };
    assert.deepEqual(JSON.parse(runAdapter(AGY_ADAPTER, mixed, fx.env)), {});
  }
});

test('Both hooks resolve Git roots for absolute edits and workspace-only events', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const [frontend] = loadConfig(fx.configPath).profiles;
  delete frontend.repoPathPattern;
  frontend.detectFiles = ['tsconfig.json'];
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend] }));
  fs.writeFileSync(path.join(fx.feRepo, 'tsconfig.json'), '{}');
  const file = path.join(fx.feRepo, 'app.ts');
  fs.writeFileSync(file, 'const x = y as any;\n');
  execFileSync('git', ['add', 'app.ts'], { cwd: fx.feRepo });
  const transcript = path.join(fx.root, 'codex.jsonl');
  const payload = { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: ' + file };
  fs.writeFileSync(transcript, JSON.stringify({ payload }));
  const input = { cwd: fx.homeDir, transcript_path: transcript, prompt: 'fix bug' };
  assert.match(runAdapter(CODEX_INJECT, input, fx.env), /FE Guardrails Card/);
  assert.match(runAdapter(CODEX_STOP, input, fx.env), /app\.ts:1/);

  delete frontend.detectFiles;
  frontend.repoPathPattern = '/my-frontend-app$';
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend] }));
  const codex = { ...input, session_id: 'anchored' };
  const agy = { conversationId: 'anchored', workspacePaths: [fx.feRepo] };
  const prompt = { ...agy, hookEventName: 'PreInvocation', lastUserInput: 'fix bug' };
  assert.match(runAdapter(CODEX_STOP, codex, fx.env), /app\.ts:1/);
  assert.match(runAdapter(AGY_ADAPTER, { ...agy, hookEventName: 'Stop' }, fx.env), /app\.ts:1/);
  assert.deepEqual({
    codex: runAdapter(CODEX_INJECT, codex, fx.env).includes('FE Guardrails Card'),
    antigravity: runAdapter(AGY_ADAPTER, prompt, fx.env).includes('FE Guardrails Card'),
  }, { codex: true, antigravity: true });
});

test('Compaction restores both regular and fallback cards once in a mixed session', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const [frontend, fallback] = loadConfig(fx.configPath).profiles;
  fallback.fallback = true;
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [frontend, fallback] }));
  const transcript = path.join(fx.root, 'codex.jsonl');
  const input = { cwd: fx.phpRepo, session_id: 'mixed', transcript_path: transcript };
  const inject = (prompt) => runAdapter(CODEX_INJECT, { ...input, prompt }, fx.env);
  assert.match(inject('fix frontend'), /FE Guardrails Card/);
  assert.match(inject('fix bug'), /PHP Guardrails Card/);
  fs.writeFileSync(transcript, JSON.stringify({ type: 'compacted' }) + '\n');
  const restored = inject('continue');
  assert.deepEqual(restored.match(/(?:FE|PHP) Guardrails Card/g).sort(), ['FE Guardrails Card', 'PHP Guardrails Card']);
  assert.equal(inject('continue'), '');
});

for (const [host, adapter, marker] of [
  ['Codex', CODEX_INJECT, { type: 'compacted' }],
  ['Claude Code', CLAUDE_ADAPTER, { type: 'system', subtype: 'compact_boundary' }],
]) {
  test(`${host}: restore active cards before continuation and consume a late transcript marker once`, (t) => {
    const fx = createFixtureEnv();
    t.after(fx.cleanup);
    const log = path.join(fx.root, 'session.jsonl');
    const event = (name, fields) => runAdapter(adapter, {
      cwd: fx.root, session_id: 'native', hook_event_name: name, transcript_path: log, ...fields,
    }, fx.env);
    const start = (fields) => event('SessionStart', { source: 'compact', ...fields });
    const prompt = (text) => event('UserPromptSubmit', { prompt: text });
    assert.match(prompt('fix frontend'), /FE Guardrails Card/);
    assert.match(prompt('fix backend'), /PHP Guardrails Card/);
    for (const source of ['startup', 'resume', 'clear', undefined]) assert.equal(start({ source }), '');
    assert.equal(start({ session_id: 'other' }), '');
    assert.equal(start({ session_id: undefined }), '');
    fs.writeFileSync(loadConfig(fx.configPath).profiles[0].cardPath, 'custom FE rule');
    const restored = JSON.parse(start({ transcript_path: undefined })).hookSpecificOutput;
    assert.equal(restored.hookEventName, 'SessionStart');
    assert.match(restored.additionalContext, /custom FE rule/);
    assert.match(restored.additionalContext, /PHP Guardrails Card/);
    const row = JSON.stringify(marker) + '\n';
    fs.writeFileSync(log, row);
    assert.equal(prompt('continue'), '');

    const read = host === 'Codex'
      ? { payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'cat ' + fx.feRuleFile }) } }
      : { message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: fx.feRuleFile } }] } };
    fs.appendFileSync(log, JSON.stringify(read) + '\n' + row);
    const again = JSON.parse(start()).hookSpecificOutput.additionalContext;
    assert.ok(again.includes(fx.feRuleFile));
    assert.equal(again.match(/custom FE rule/g).length, 1);
    assert.equal(prompt('continue'), '');
    fs.appendFileSync(log, row);
    assert.match(prompt('continue'), /Context compaction detected/);
    assert.equal(prompt('continue'), '');
  });

  test(`${host}: queued compactions restore once and keep the next marker-only fallback`, (t) => {
    const fx = createFixtureEnv();
    t.after(fx.cleanup);
    const log = path.join(fx.root, 'session.jsonl');
    const run = (fields) => runAdapter(adapter, {
      cwd: fx.root, session_id: 'queued', transcript_path: log, ...fields,
    }, fx.env);
    const compact = () => run({ hook_event_name: 'SessionStart', source: 'compact' });
    const prompt = (text) => run({ hook_event_name: 'UserPromptSubmit', prompt: text });
    const row = JSON.stringify(marker) + '\n';
    assert.match(prompt('fix frontend'), /FE Guardrails Card/);

    for (const count of [2, 3]) {
      // The first hook already sees all markers for the pending continuation.
      fs.appendFileSync(log, row.repeat(count));
      assert.match(compact(), /FE Guardrails Card/);
      for (let i = 1; i < count; i++) assert.equal(compact(), '');
      assert.equal(prompt('continue'), '');

      // Advancing the count for a duplicate would mask this marker.
      fs.appendFileSync(log, row);
      assert.match(prompt('continue'), /FE Guardrails Card/);
      assert.equal(prompt('continue'), '');
    }

    // A prompt ends a partial batch, even when it matches no profile.
    fs.appendFileSync(log, row.repeat(2));
    assert.match(compact(), /FE Guardrails Card/);
    assert.equal(prompt('continue'), '');
    assert.match(compact(), /FE Guardrails Card/);
    fs.appendFileSync(log, row);
    assert.equal(prompt('continue'), '');
  });

  test(`${host}: compact keeps scope and restores only previously active profiles`, (t) => {
    const fx = createFixtureEnv();
    t.after(fx.cleanup);
    const config = loadConfig(fx.configPath);
    config.workspaceScopePattern = 'my-frontend-app|legacy-php-api';
    fs.writeFileSync(fx.configPath, JSON.stringify(config));
    const run = (fields) => runAdapter(adapter, { session_id: 'scope', ...fields }, fx.env);
    run({ hook_event_name: 'UserPromptSubmit', cwd: fx.feRepo, prompt: 'fix frontend' });
    const compact = { hook_event_name: 'SessionStart', source: 'compact' };
    assert.equal(run({ ...compact, cwd: fx.root }), '');
    const text = run({ ...compact, cwd: fx.phpRepo });
    assert.match(text, /FE Guardrails Card/);
    assert.doesNotMatch(text, /PHP Guardrails Card/);
  });
}

test('Compaction markers on a 1 MiB block boundary are counted exactly once per event', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const log = path.join(fx.root, 'large.jsonl');
  for (const [host, token] of [['codex', '"type":"compacted"'], ['claude', '"subtype":"compact_boundary"'], ['antigravity', '"type":"CHECKPOINT"']]) {
    for (const offset of [-2, 0, 4]) {
      const prefix = ' '.repeat(1024 * 1024 - token.length - 1 + offset);
      fs.writeFileSync(log, prefix + '{' + token + '}\n{' + token + '}\n');
      assert.equal(readTranscriptInfo(log, host).compactedCount, 2, host);
    }
  }
});

test('Antigravity: restore once on advisory and rotated checkpoints without activating the cwd profile', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const log = path.join(fx.homeDir, 'steps.jsonl');
  const invoke = (cwd, lastUserInput) => JSON.parse(runAdapter(AGY_ADAPTER, {
    hookEventName: 'PreInvocation', conversationId: 'restore', transcriptPath: '~/steps.jsonl', cwd, lastUserInput,
  }, fx.env));
  assert.ok(invoke(fx.phpRepo, 'fix backend').injectSteps);
  // Check a batch first, then rotated transcripts with the same number of checkpoints.
  for (const steps of [[5, 10], [20], [50]]) {
    const rows = steps.map((step_index) =>
      JSON.stringify({ step_index, type: 'CHECKPOINT', created_at: String(step_index) })
    );
    fs.writeFileSync(log, rows.join('\n') + '\n');
    const restored = invoke(fx.feRepo, 'what do you think?').injectSteps[0].systemMessage.systemMessage;
    assert.match(restored, /PHP Guardrails Card/);
    assert.doesNotMatch(restored, /FE Guardrails Card/);
    assert.deepEqual(invoke(fx.feRepo), {});
  }
  assert.ok(invoke(fx.feRepo, 'fix frontend').injectSteps);
});

test('Codex inject: initial injection, deduplication, and compaction re-injection with rule index', () => {
  const fx = createFixtureEnv();
  try {
    const transcript = path.join(fx.root, 'codex.jsonl');
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          input: `cat ${fx.feRuleFile} ${fx.feRuleFile} /non/existent/.agents/rules/missing.md`,
        },
      }) + '\n'
    );

    // 1. First prompt injects FE card without rule index
    const out1 = runAdapter(
      CODEX_INJECT,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        cwd: fx.feRepo,
        prompt: 'Fix this frontend component bug',
        transcript_path: transcript,
      },
      fx.env
    );
    const ctx1 = JSON.parse(out1).hookSpecificOutput.additionalContext;
    assert.ok(ctx1.includes('# FE Guardrails Card'));
    assert.ok(ctx1.includes('rules_loaded:'));
    assert.ok(!ctx1.includes('Post-Compaction Read Rules Index'));

    // 2. Second prompt without compaction stays silent
    const out2 = runAdapter(
      CODEX_INJECT,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        cwd: fx.feRepo,
        prompt: 'Continue fixing',
        transcript_path: transcript,
      },
      fx.env
    );
    assert.equal(out2, '');

    // 3. Compaction event + short prompt triggers re-injection with deduplicated rule index
    fs.appendFileSync(transcript, JSON.stringify({ type: 'compacted' }) + '\n');
    const out3 = runAdapter(
      CODEX_INJECT,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        cwd: fx.feRepo,
        prompt: '继续',
        transcript_path: transcript,
      },
      fx.env
    );
    const ctx3 = JSON.parse(out3).hookSpecificOutput.additionalContext;
    assert.ok(ctx3.includes('Context compaction detected'));
    assert.ok(ctx3.includes('Post-Compaction Read Rules Index'));
    assert.ok(ctx3.includes(`- ${fx.feRuleFile}`));
    assert.ok(!ctx3.includes('missing.md'));
    assert.equal((ctx3.match(/coding\.md/g) || []).length, 1);

    // 4. Next prompt under same compactedCount stays silent
    const out4 = runAdapter(
      CODEX_INJECT,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        cwd: fx.feRepo,
        prompt: '继续改代码',
        transcript_path: transcript,
      },
      fx.env
    );
    assert.equal(out4, '');
  } finally {
    fx.cleanup();
  }
});

test('Antigravity adapter: CHECKPOINT re-injection strips quoted Path args and skips advisory-only prompts', () => {
  const fx = createFixtureEnv();
  try {
    const transcript = path.join(fx.root, 'agy.jsonl');
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'read_file', args: { Path: `"${fx.feRuleFile}"` } },
        ],
      }) + '\n'
    );

    // Advisory-only prompt does not inject
    const adv = JSON.parse(
      runAdapter(
        AGY_ADAPTER,
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-1',
          cwd: fx.feRepo,
          workspacePaths: [fx.feRepo],
          lastUserInput: '这个方案怎么样？有什么建议吗',
          transcriptPath: transcript,
        },
        fx.env
      )
    );
    assert.deepEqual(adv, {});

    // Coding prompt injects
    const first = JSON.parse(
      runAdapter(
        AGY_ADAPTER,
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-1',
          cwd: fx.feRepo,
          workspacePaths: [fx.feRepo],
          lastUserInput: '帮我修复前端组件 bug',
          transcriptPath: transcript,
        },
        fx.env
      )
    );
    assert.ok(first.injectSteps[0].systemMessage.systemMessage.includes('# FE Guardrails Card'));

    // CHECKPOINT triggers re-injection with unquoted rule path
    fs.appendFileSync(transcript, JSON.stringify({ step_index: 20, type: 'CHECKPOINT', content: '# Resuming from a compaction' }) + '\n');
    const reinj = JSON.parse(
      runAdapter(
        AGY_ADAPTER,
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-1',
          cwd: fx.feRepo,
          workspacePaths: [fx.feRepo],
          lastUserInput: '继续',
          transcriptPath: transcript,
        },
        fx.env
      )
    );
    const msg = reinj.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes('Context compaction detected'));
    assert.ok(msg.includes(`- ${fx.feRuleFile}`));
    assert.ok(!msg.includes(`"${fx.feRuleFile}"`));
  } finally {
    fx.cleanup();
  }
});

test('Claude Code adapter: UserPromptSubmit injection and compact_boundary re-injection', () => {
  const fx = createFixtureEnv();
  try {
    const transcript = path.join(fx.root, 'claude.jsonl');
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: fx.feRuleFile } }],
        },
      }) + '\n'
    );

    const out1 = runAdapter(
      CLAUDE_ADAPTER,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'claude-1',
        cwd: fx.feRepo,
        prompt: 'Implement this TS component',
        transcript_path: transcript,
      },
      fx.env
    );
    assert.ok(JSON.parse(out1).hookSpecificOutput.additionalContext.includes('# FE Guardrails Card'));

    fs.appendFileSync(transcript, JSON.stringify({ subtype: 'compact_boundary' }) + '\n');
    const out2 = runAdapter(
      CLAUDE_ADAPTER,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'claude-1',
        cwd: fx.feRepo,
        prompt: 'continue',
        transcript_path: transcript,
      },
      fx.env
    );
    const ctx2 = JSON.parse(out2).hookSpecificOutput.additionalContext;
    assert.ok(ctx2.includes('Context compaction detected'));
    assert.ok(ctx2.includes(`- ${fx.feRuleFile}`));
  } finally {
    fx.cleanup();
  }
});

test('Stop checks: catches `as any` & recent commit HEAD, skips tests/comments/strings, and prevents infinite loops', () => {
  const fx = createFixtureEnv();
  try {
    // Prepare frontend diff: 1 real violation + 1 comment + 1 test file (should ignore last two)
    fs.mkdirSync(path.join(fx.feRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.feRepo, 'src', 'app.ts'),
      '// const ignored = x as any;\nexport const bad = (x: unknown) => x as any;\n'
    );
    fs.writeFileSync(path.join(fx.feRepo, 'src', 'app.spec.ts'), 'export const okInTest = (x: unknown) => x as any;\n');
    execFileSync('git', ['add', 'src/app.ts', 'src/app.spec.ts'], { cwd: fx.feRepo });

    const feStop1 = JSON.parse(
      runAdapter(
        CODEX_STOP,
        { session_id: 'stop-1', cwd: fx.feRepo, transcript_path: '', stop_hook_active: false },
        fx.env
      )
    );
    assert.equal(feStop1.decision, 'block');
    assert.ok(feStop1.reason.includes('src/app.ts:2'));
    assert.ok(!feStop1.reason.includes('src/app.spec.ts'));

    // Same diff hash must not block twice (anti-loop #2)
    const feStop2 = runAdapter(
      CODEX_STOP,
      { session_id: 'stop-1', cwd: fx.feRepo, transcript_path: '', stop_hook_active: false },
      fx.env
    );
    assert.equal(feStop2, '');

    // stop_hook_active=true must never block (anti-loop #1)
    const feStopActive = runAdapter(
      CODEX_STOP,
      { session_id: 'stop-fresh', cwd: fx.feRepo, transcript_path: '', stop_hook_active: true },
      fx.env
    );
    assert.equal(feStopActive, '');

    // Backend PHP: string literal "?->" is ignored, real PHP 7.4 fn() after fresh git commit is caught via HEAD scan
    fs.writeFileSync(
      path.join(fx.phpRepo, 'src', 'service.php'),
      '<?php\n$doc = "example ?-> text";\n$f = fn($x) => $x + 1;\n'
    );
    execFileSync('git', ['add', 'src/service.php'], { cwd: fx.phpRepo });
    execFileSync('git', ['commit', '-q', '-m', 'add service'], { cwd: fx.phpRepo });

    const phpTranscript = path.join(fx.root, 'php-agy.jsonl');
    fs.writeFileSync(
      phpTranscript,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: `git -C ${fx.phpRepo} commit -m "add service"` } }],
      }) + '\n'
    );

    const phpStop = JSON.parse(
      runAdapter(
        AGY_ADAPTER,
        {
          hookEventName: 'Stop',
          conversationId: 'php-conv-1',
          cwd: fx.phpRepo,
          transcriptPath: phpTranscript,
          continuationActive: false,
          terminationReason: 'NO_TOOL_CALL',
        },
        fx.env
      )
    );
    assert.equal(phpStop.decision, 'continue');
    assert.ok(phpStop.reason.includes('src/service.php:3'));
    assert.ok(!phpStop.reason.includes('src/service.php:2'));
  } finally {
    fx.cleanup();
  }
});

test('Doctor: check the actual Git root and suggest a literal pattern without changing config', () => {
  const fx = createFixtureEnv();
  try {
    const check = (dir) => spawnSync(NODE, [INSTALLER, '--doctor', '--repo', dir], {
      encoding: 'utf8',
      env: { ...process.env, ...fx.env, GIT_DIR: path.join(fx.phpRepo, '.git'), GIT_WORK_TREE: fx.phpRepo },
    });
    const matched = check(path.dirname(fx.feRuleFile));
    assert.equal(matched.status, 0);
    assert.match(matched.stdout, /Stop profiles: frontend/);
    assert.equal(check(fx.homeDir).status, 1);

    const repo = path.join(fx.root, 'shop.ui (v2)+');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const original = fs.readFileSync(fx.configPath, 'utf8');
    const miss = check(repo);
    assert.equal(miss.status, 1);
    assert.match(miss.stdout, /NO MATCH/);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), original);

    const suggestion = JSON.parse(miss.stdout.split('\n').find((line) => line.startsWith('{"repoPathPattern"')));
    const cfg = JSON.parse(original);
    cfg.profiles[0].repoPathPattern = suggestion.repoPathPattern;
    fs.writeFileSync(fx.configPath, JSON.stringify(cfg));
    assert.match(check(repo).stdout, /Stop profiles: frontend/);
    const other = toPosixPath(fs.realpathSync(repo)).replace('shop.ui', 'shopXui');
    assert.equal(new RegExp(suggestion.repoPathPattern, 'i').test(other), false);
    const equals = execFileSync(NODE, [INSTALLER, '--doctor', `--repo=${repo}`], {
      encoding: 'utf8',
      env: { ...process.env, ...fx.env },
    });
    assert.match(equals, /Stop profiles: frontend/);
    const withTarget = spawnSync(NODE, [INSTALLER, '--target', 'codex', `--repo=${repo}`, '--home', fx.homeDir]);
    assert.equal(withTarget.status, 1);
    assert.ok(!fs.existsSync(path.join(fx.homeDir, '.codex', 'hooks.json')));
  } finally {
    fx.cleanup();
  }
});

test('Doctor: use the same file markers and fallback precedence as Stop, including profiles.d', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const dir = path.join(path.dirname(fx.configPath), 'profiles.d');
  fs.mkdirSync(dir);
  fs.writeFileSync(fx.configPath, JSON.stringify({ profiles: [{ id: 'general', fallback: true, cardPath: 'cards/php.md' }] }));
  fs.writeFileSync(path.join(dir, 'web.json'), JSON.stringify({
    id: 'web', detectFiles: ['tsconfig.json'], cardPath: 'cards/fe.md',
  }));
  const doctor = () => execFileSync(NODE, [INSTALLER, '--doctor', '--repo', path.dirname(fx.feRuleFile)], {
    encoding: 'utf8', env: { ...process.env, ...fx.env },
  });
  assert.match(doctor(), /^Stop profiles: general$/m);
  fs.writeFileSync(path.join(fx.feRepo, 'tsconfig.json'), '{}');
  assert.match(doctor(), /^Stop profiles: web$/m);

  const config = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
  config.workspaceScopePattern = 'legacy-php-api';
  fs.writeFileSync(fx.configPath, JSON.stringify(config));
  const excluded = spawnSync(NODE, [INSTALLER, '--doctor', '--repo', fx.feRepo], {
    encoding: 'utf8', env: { ...process.env, ...fx.env },
  });
  assert.equal(excluded.status, 1);
  assert.match(excluded.stdout, /OUT OF SCOPE.*workspaceScopePattern/);
  assert.doesNotMatch(excluded.stdout, /repoPathPattern/);
});

test('Installer: idempotent merge preserves existing hooks and cleanly uninstalls', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-install-'));
  try {
    // Seed existing Codex hook to verify merge does not overwrite user entries
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexHooks = path.join(codexDir, 'hooks.json');
    fs.writeFileSync(
      codexHooks,
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] } }, null, 2)
    );

    // Install twice to test idempotency
    execFileSync(NODE, [INSTALLER, '--target', 'all', '--home', tmpHome], { encoding: 'utf8' });
    execFileSync(NODE, [INSTALLER, '--target', 'all', '--home', tmpHome], { encoding: 'utf8' });

    const merged = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
    assert.equal(merged.hooks.UserPromptSubmit.length, 2);
    assert.equal(merged.hooks.UserPromptSubmit[0].hooks[0].command, 'echo user-hook');
    assert.ok(fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'agent-coding-guardrails', 'hooks.json')));
    assert.ok(fs.existsSync(path.join(tmpHome, '.claude', 'settings.json')));

    // Doctor runs cleanly
    const doctorOut = execFileSync(NODE, [INSTALLER, '--doctor', '--home', tmpHome], { encoding: 'utf8' });
    assert.ok(doctorOut.includes('Codex hooks: INSTALLED'));
    assert.ok(doctorOut.includes('Antigravity plugin: INSTALLED'));
    assert.ok(doctorOut.includes('Claude Code hooks: INSTALLED'));

    // Uninstall removes only our hooks and preserves existing user hook
    execFileSync(NODE, [INSTALLER, '--target', 'all', '--uninstall', '--home', tmpHome], { encoding: 'utf8' });
    const afterUninstall = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
    assert.equal(afterUninstall.hooks.UserPromptSubmit.length, 1);
    assert.equal(afterUninstall.hooks.UserPromptSubmit[0].hooks[0].command, 'echo user-hook');
    assert.ok(!fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'agent-coding-guardrails')));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Upgrade registers compact without replacing custom profiles, cards, hooks or plugin metadata', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const configDir = path.dirname(fx.configPath);
  const files = [
    fx.configPath, path.join(configDir, 'cards', 'general.md'), path.join(configDir, 'profiles.d', 'team.json'),
  ];
  fs.mkdirSync(path.dirname(files[2]));
  fs.writeFileSync(files[1], '# Custom preset\n');
  fs.writeFileSync(files[2], '{"id":"team","cardPath":"cards/general.md","repoPathPattern":"team-repo"}\n');
  const original = files.map((file) => fs.readFileSync(file));
  const install = (...args) => execFileSync(NODE, [INSTALLER, '--home', fx.homeDir, ...args], { encoding: 'utf8', env: { ...process.env, ...fx.env } });
  const codex = path.join(fx.homeDir, '.codex', 'hooks.json');
  const claude = path.join(fx.homeDir, '.claude', 'settings.json');
  const plugin = path.join(fx.homeDir, '.gemini', 'config', 'plugins', 'agent-coding-guardrails');
  const ag = path.join(plugin, 'hooks.json');
  const manifest = path.join(plugin, 'plugin.json');
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const custom = { type: 'command', command: 'node /other/src/adapters/codex-inject.mjs' };
  const keep = { type: 'command', command: 'echo user-hook' };
  const group = { matcher: '^compact$', hooks: [keep], description: 'my session hooks' };
  const managed = (file) => ({ type: 'command', command: `node /old/agent-coding-guardrails/src/adapters/${file}.mjs` });
  const key = 'agent-coding-guardrails';
  for (const file of [codex, claude, ag]) fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const file of [codex, claude]) {
    const inject = { ...managed(file === codex ? 'codex-inject' : 'claude-code'), timeout: 42 };
    const stop = managed(file === codex ? 'codex-stop' : 'claude-code');
    fs.writeFileSync(file, JSON.stringify({ untouched: 7, hooks: {
      SessionStart: [group], UserPromptSubmit: [{ hooks: [inject, custom, keep] }], Stop: [{ hooks: [keep, stop] }],
    } }));
  }
  fs.writeFileSync(ag, JSON.stringify({ other: { Stop: [keep] }, [key]: { PreInvocation: [keep, managed('antigravity')], Stop: [keep] } }));
  fs.writeFileSync(manifest, JSON.stringify({ name: key, version: '0.1.3', displayName: 'My plugin', extra: true }));
  fs.writeFileSync(path.join(plugin, 'mine.md'), 'my rules');
  assert.match(install('--doctor'), /SessionStart.*compact/);
  install('--target', 'all');
  const upgraded = [codex, claude, ag, manifest].map(read);
  install('--target', 'all');
  assert.deepEqual([codex, claude, ag, manifest].map(read), upgraded);
  assert.deepEqual(files.map((file) => fs.readFileSync(file)), original);
  for (const file of [codex, claude]) {
    const { hooks, untouched } = read(file);
    assert.equal(untouched, 7);
    assert.deepEqual(hooks.SessionStart[0], group);
    assert.equal(hooks.SessionStart.length, 2);
    assert.equal(hooks.SessionStart[1].matcher, '^compact$');
    const prompt = hooks.UserPromptSubmit[0].hooks[0];
    assert.equal(prompt.timeout, 42);
    assert.equal(hooks.SessionStart[1].hooks[0].command, prompt.command);
    assert.deepEqual(hooks.UserPromptSubmit[0].hooks.slice(1), [custom, keep]);
    assert.equal(hooks.UserPromptSubmit.flatMap(g => g.hooks).length, 3);
  }
  assert.equal(read(ag)[key].PreInvocation.length, 2);
  assert.equal(read(manifest).displayName, 'My plugin');
  assert.equal(read(manifest).extra, true);
  assert.equal(read(manifest).version, read(path.join(REPO_ROOT, 'package.json')).version);
  const backups = path.join(configDir, 'backups', 'antigravity');
  const priorManifest = fs.readdirSync(backups).find((name) => name.startsWith('plugin.json.bak.'));
  assert.equal(read(path.join(backups, priorManifest)).version, '0.1.3');
  assert.match(install('--doctor'), /Codex hooks: INSTALLED/);
  install('--target', 'all', '--uninstall');
  for (const file of [codex, claude]) {
    assert.deepEqual(read(file).hooks, {
      SessionStart: [group], UserPromptSubmit: [{ hooks: [custom, keep] }], Stop: [{ hooks: [keep] }],
    });
  }
  assert.deepEqual(read(ag), { other: { Stop: [keep] }, [key]: { PreInvocation: [keep], Stop: [keep] } });
  assert.equal(fs.readFileSync(path.join(plugin, 'mine.md'), 'utf8'), 'my rules');
  assert.deepEqual(files.map((file) => fs.readFileSync(file)), original);
});

test('Doctor reports missing Stop, ignores unrelated SessionStart sources and never changes invalid settings', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);
  const file = path.join(fx.homeDir, '.codex', 'hooks.json');
  const claude = path.join(fx.homeDir, '.claude', 'settings.json');
  const run = (...args) => execFileSync(NODE, [INSTALLER, '--home', fx.homeDir, ...args], { encoding: 'utf8' });
  run('--target', 'all');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.hooks.SessionStart[0].matcher = 'startup';
  delete data.hooks.Stop;
  fs.writeFileSync(file, JSON.stringify(data));
  fs.writeFileSync(claude, '{invalid');
  const result = run('--doctor');
  assert.match(result, /Codex hooks: PARTIAL .*SessionStart .*Stop/);
  assert.match(result, /Claude Code hooks: INVALID/);
  assert.equal(fs.readFileSync(claude, 'utf8'), '{invalid');
});

test('Windows path compatibility: drive letters, JSON-escaped backslashes, 8.3 short paths (~), and rule extraction', () => {
  // expandHome supports both ~/ and ~\
  assert.equal(expandHome('~\\cards\\fe.md', '/fake/home'), path.join('/fake/home', 'cards\\fe.md'));
  assert.equal(toPosixPath('C:\\Users\\ADMINI~1\\repo\\.agents\\rules\\coding.md'), 'C:/Users/ADMINI~1/repo/.agents/rules/coding.md');

  const rawToolLog = [
    'read C:\\Users\\ADMINI~1\\work\\web-app\\.agents\\rules\\base-coding.md',
    '{"Path":"C:\\\\Users\\\\Alice\\\\work\\\\web-app\\\\.agents\\\\rules\\\\git-rules.md"}',
    'read D:/projects/web-app/.agents/rules/base-coding.md',
  ].join('\n');

  const paths = extractAbsolutePaths(rawToolLog);
  assert.ok(paths.includes('C:\\Users\\ADMINI~1\\work\\web-app\\.agents\\rules\\base-coding.md'));
  assert.ok(paths.includes('C:\\Users\\Alice\\work\\web-app\\.agents\\rules\\git-rules.md'));
  assert.ok(paths.includes('D:/projects/web-app/.agents/rules/base-coding.md'));

  // Extract rule paths with Windows case-insensitive dedupe & POSIX regex matching
  const profiles = [{ rulePathPatterns: ['/\\.agents/rules/[A-Za-z0-9._/-]+\\.md$'] }];
  const found = extractReadRulePaths(
    'C:\\Users\\ADMINI~1\\repo\\.agents\\rules\\coding.md\nc:\\users\\admini~1\\repo\\.agents\\rules\\coding.md\nC:\\\\Users\\\\ADMINI~1\\\\repo\\\\.agents\\\\rules\\\\git.md',
    profiles,
    8,
    { checkFile: (p) => p }
  );
  assert.equal(found.length, 2);
  assert.equal(toPosixPath(found[0]).toLowerCase(), 'c:/users/admini~1/repo/.agents/rules/coding.md');
  assert.equal(toPosixPath(found[1]).toLowerCase(), 'c:/users/admini~1/repo/.agents/rules/git.md');
});

test('Custom config isolates state directory and respects relative stateDir / cardPath', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-custom-state-'));
  try {
    const customDir = path.join(root, 'team-profile');
    const defaultHome = path.join(root, 'home');
    fs.mkdirSync(path.join(customDir, 'cards'), { recursive: true });
    fs.mkdirSync(defaultHome, { recursive: true });

    fs.writeFileSync(path.join(customDir, 'cards', 'fe.md'), '# Custom Relative Card\n');
    const customConfigPath = path.join(customDir, 'config.json');
    fs.writeFileSync(
      customConfigPath,
      JSON.stringify({
        version: 1,
        profiles: [
          {
            id: 'frontend',
            label: 'Frontend',
            cardPath: './cards/fe.md',
            repoPathPattern: 'demo-fe',
            promptPattern: 'frontend',
          },
        ],
      })
    );

    const out = runAdapter(
      CODEX_INJECT,
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'custom-sess',
        cwd: '/tmp/demo-fe',
        prompt: 'fix frontend bug',
        transcript_path: '',
      },
      { HOME: defaultHome, AGENT_GUARDRAILS_CONFIG: customConfigPath }
    );
    assert.ok(JSON.parse(out).hookSpecificOutput.additionalContext.includes('# Custom Relative Card'));

    // State file must be stored under customDir/state, NOT under defaultHome/.config/...
    assert.ok(fs.existsSync(path.join(customDir, 'state', 'codex-inject-custom-sess.json')));
    assert.ok(!fs.existsSync(path.join(defaultHome, '.config', 'agent-coding-guardrails', 'state')));

    // Explicit relative config.stateDir resolves relative to config file directory
    assert.equal(
      resolveStateDir({ config: { _configPath: customConfigPath, stateDir: './my-state' } }),
      path.join(customDir, 'my-state')
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Installer win32 mode: double-quoted commands, backslash deduplication, and clean uninstall', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-win-install-'));
  try {
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexHooks = path.join(codexDir, 'hooks.json');
    // Seed an existing Windows-style managed hook (with backslashes) + a user hook
    fs.writeFileSync(
      codexHooks,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: 'command', command: 'echo keep-user-hook' }] },
              {
                hooks: [
                  {
                    type: 'command',
                    command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\ADMINI~1\\agent-coding-guardrails\\src\\adapters\\codex-inject.mjs"',
                  },
                ],
              },
            ],
          },
        },
        null,
        2
      )
    );

    execFileSync(
      NODE,
      [
        INSTALLER,
        '--target',
        'all',
        '--home',
        tmpHome,
        '--platform',
        'win32',
        '--node',
        'C:\\Program Files\\nodejs\\node.exe',
      ],
      { encoding: 'utf8' }
    );

    const merged = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
    assert.equal(merged.hooks.UserPromptSubmit.length, 2, 'Should deduplicate old Windows backslash managed hook');
    const cmd = merged.hooks.UserPromptSubmit[1].hooks[0].command;
    assert.ok(cmd.startsWith('"C:\\Program Files\\nodejs\\node.exe" "'), 'Windows command must use double quotes for cmd /c');
    assert.equal(merged.hooks.SessionStart[0].matcher, '^compact$');
    assert.equal(merged.hooks.SessionStart[0].hooks[0].command, cmd);

    const agyHooks = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'agent-coding-guardrails', 'hooks.json'), 'utf8')
    );
    assert.ok(agyHooks['agent-coding-guardrails'].PreInvocation[0].command.startsWith('"C:\\Program Files\\nodejs\\node.exe" "'));

    // Uninstall cleanly removes the Windows hook while keeping user hook
    execFileSync(NODE, [INSTALLER, '--target', 'all', '--uninstall', '--home', tmpHome, '--platform', 'win32'], {
      encoding: 'utf8',
    });
    const afterUninstall = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
    assert.equal(afterUninstall.hooks.UserPromptSubmit.length, 1);
    assert.equal(afterUninstall.hooks.UserPromptSubmit[0].hooks[0].command, 'echo keep-user-hook');
    assert.equal(afterUninstall.hooks.SessionStart, undefined);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('globalStopChecks & includeComments: catches secrets, .env, conflict markers, debugger, @ts-nocheck while allowing .env.example', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-global-stop-'));
  try {
    const repo = path.join(root, 'web-app');
    const cfgDir = path.join(root, 'cfg');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), '# init\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    // Load actual starter config example and point profile to our temp repo
    const exampleCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'guardrails.config.example.json'), 'utf8'));
    const cfgPath = path.join(cfgDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(exampleCfg, null, 2));

    // Stage .env.example (must pass), .env.local (must block), and source with @ts-nocheck, debugger, conflict marker, fake key
    fs.writeFileSync(path.join(repo, '.env.example'), 'PORT=3000\n');
    fs.writeFileSync(path.join(repo, '.env.local'), 'SECRET=123\n');
    const fakeAwsKey = 'AKIA' + '1234567890ABCDEF';
    fs.writeFileSync(
      path.join(repo, 'src', 'bad.ts'),
      [
        '// @ts-nocheck',
        'debugger;',
        `const key = "${fakeAwsKey}";`,
        '<<<<<<< HEAD',
      ].join('\n') + '\n'
    );
    execFileSync('git', ['add', '.env.example', '.env.local', 'src/bad.ts'], { cwd: repo });

    const out = JSON.parse(
      runAdapter(
        CODEX_STOP,
        { session_id: 'global-stop-1', cwd: repo, transcript_path: '', stop_hook_active: false },
        { AGENT_GUARDRAILS_CONFIG: cfgPath }
      )
    );
    assert.equal(out.decision, 'block');
    assert.ok(out.reason.includes('.env.local'), 'Should catch .env.local');
    assert.ok(!out.reason.includes('.env.example'), 'Should allow .env.example');
    assert.ok(out.reason.includes('@ts-nocheck'), 'Should catch @ts-nocheck comment bypass');
    assert.ok(out.reason.includes('debugger'), 'Should catch debugger statement');
    assert.ok(out.reason.includes('hardcoded secret'), 'Should catch AWS key pattern');
    assert.ok(out.reason.includes('merge conflict'), 'Should catch conflict marker');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Review intent (including Chinese 审查/评审/diff) triggers injection with 4-point verdict reminder while regular coding prompts stay quiet', (t) => {
  const fx = createFixtureEnv();
  t.after(fx.cleanup);

  // Chinese review prompt in Antigravity should pass intent gate and carry 4-point verdict reminder
  const reviewOut = JSON.parse(
    runAdapter(
      AGY_ADAPTER,
      {
        hookEventName: 'PreInvocation',
        conversationId: 'review-zh-1',
        cwd: fx.feRepo,
        workspacePaths: [fx.feRepo],
        lastUserInput: '帮我审查一下前端改动',
        transcriptPath: '',
      },
      fx.env
    )
  );
  const reviewMsg = reviewOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(reviewMsg.includes('# FE Guardrails Card'), 'Chinese 审查 prompt should inject FE card');
  assert.ok(reviewMsg.includes('mandatory 4-point verdict'), 'Review prompt should include 4-point verdict reminder in header');

  // Ordinary coding prompt should not append the review-only reminder in header
  const editOut = JSON.parse(
    runAdapter(
      AGY_ADAPTER,
      {
        hookEventName: 'PreInvocation',
        conversationId: 'edit-zh-1',
        cwd: fx.feRepo,
        workspacePaths: [fx.feRepo],
        lastUserInput: '帮我修复前端组件问题',
        transcriptPath: '',
      },
      fx.env
    )
  );
  const editMsg = editOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(editMsg.includes('# FE Guardrails Card'));
  assert.ok(!editMsg.includes('mandatory 4-point verdict'), 'Non-review edit prompt should not append review header reminder');
});
