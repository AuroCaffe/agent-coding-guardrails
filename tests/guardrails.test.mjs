import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
    env: { HOME: homeDir, AGENT_GUARDRAILS_CONFIG: configPath },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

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
