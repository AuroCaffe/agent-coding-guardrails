#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clearGitLocalEnv, compileRegex, gitRoot, loadConfig, matchesWorkspaceScope, matchRepoProfiles,
  resolveConfigRelativePath, resolveStateDir, toPosixPath,
} from './core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function quoteArg(p, platform = process.platform) {
  if (platform === 'win32') {
    return `"${String(p).replace(/"/g, '\\"')}"`;
  }
  return `'${String(p).replace(/'/g, "'\\''")}'`;
}

function buildHookCommand(nodeBin, scriptPath, platform = process.platform) {
  return `${quoteArg(nodeBin, platform)} ${quoteArg(scriptPath, platform)}`;
}

function parseArgs(argv) {
  const args = {
    target: '',
    uninstall: false,
    doctor: false,
    home: os.homedir(),
    nodeBin: process.execPath,
    platform: process.platform,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) {
      args.target = argv[++i].toLowerCase();
    } else if (a === '--home' && argv[i + 1]) {
      args.home = path.resolve(argv[++i]);
    } else if (a === '--node' && argv[i + 1]) {
      args.nodeBin = argv[++i];
    } else if (a === '--platform' && argv[i + 1]) {
      args.platform = argv[++i].toLowerCase();
    } else if (a === '--uninstall') {
      args.uninstall = true;
    } else if (a === '--doctor') {
      args.doctor = true;
    } else if (a === '--repo' || a.startsWith('--repo=')) {
      const repo = a === '--repo' ? argv[++i] : a.slice('--repo='.length);
      if (!repo || repo.startsWith('--')) {
        console.error('Expected a Git directory after --repo.');
        process.exit(1);
      }
      args.repo = repo;
    } else if (a === '--help' || a === '-h') {
      args.help = true;
    }
  }
  return args;
}

function printHelp() {
  console.log(`agent-coding-guardrails installer (zero dependencies)

Usage:
  node src/install.mjs --target <codex|antigravity|claude|all> [--uninstall]
  node src/install.mjs --doctor [--repo <path>]

Options:
  --target <name>       Host to configure: codex, antigravity, claude, or all
  --uninstall           Remove hooks registered by agent-coding-guardrails (keeps your config/cards)
  --doctor              Check config, guardrail cards, state dir, and host hook registration
  --repo <path>         With --doctor, check which Stop profiles match this Git repository
  --node <path>         Override Node binary path (defaults to current process.execPath)
  --home <path>         Override home directory (useful for isolated testing)
  --platform <os>       Override shell quoting style: win32, darwin, or linux
`);
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function backupAndWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const backup = `${filePath}.bak.${Date.now()}`;
    fs.copyFileSync(filePath, backup);
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

function ensureUserConfig(homeDir) {
  const configDir = path.join(homeDir, '.config', 'agent-coding-guardrails');
  const cardsDir = path.join(configDir, 'cards');
  const configFile = path.join(configDir, 'config.json');
  fs.mkdirSync(cardsDir, { recursive: true });

  const presetsDir = path.join(REPO_ROOT, 'presets');
  for (const name of fs.readdirSync(presetsDir)) {
    if (!name.endsWith('.md')) continue;
    const dst = path.join(cardsDir, name);
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(path.join(presetsDir, name), dst);
    }
  }

  if (!fs.existsSync(configFile)) {
    fs.copyFileSync(path.join(REPO_ROOT, 'guardrails.config.example.json'), configFile);
    console.log(`[config] Created starter config: ${configFile}`);
  } else {
    console.log(`[config] Preserved existing config: ${configFile}`);
  }
  return configFile;
}

const MANAGED_ADAPTER_RE =
  /(?:^|\/)src\/adapters\/(?:codex-inject|codex-stop|antigravity|claude-code)\.mjs(?:$|["'\s])/i;

function isManagedCommand(cmd) {
  if (typeof cmd !== 'string') return false;
  const normalized = toPosixPath(cmd);
  return (
    normalized.toLowerCase().includes('agent-coding-guardrails/src/adapters/') ||
    MANAGED_ADAPTER_RE.test(normalized)
  );
}

function mergeArrayHookEvent(eventList, newEntry) {
  const cleaned = (Array.isArray(eventList) ? eventList : []).filter((group) => {
    const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
    return !hooks.some((h) => isManagedCommand(h?.command) || isManagedCommand(h?.commandWindows));
  });
  cleaned.push(newEntry);
  return cleaned;
}

function stripArrayHookEvent(eventList) {
  return (Array.isArray(eventList) ? eventList : []).filter((group) => {
    const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
    return !hooks.some((h) => isManagedCommand(h?.command) || isManagedCommand(h?.commandWindows));
  });
}

function installCodex(homeDir, nodeBin, platform, uninstall) {
  const hooksFile = path.join(homeDir, '.codex', 'hooks.json');
  if (uninstall) {
    if (!fs.existsSync(hooksFile)) {
      console.log('[codex] hooks.json not found, nothing to remove.');
      return;
    }
    const data = readJsonSafe(hooksFile, { hooks: {} });
    data.hooks = data.hooks || {};
    if (data.hooks.UserPromptSubmit) data.hooks.UserPromptSubmit = stripArrayHookEvent(data.hooks.UserPromptSubmit);
    if (data.hooks.Stop) data.hooks.Stop = stripArrayHookEvent(data.hooks.Stop);
    backupAndWriteJson(hooksFile, data);
    console.log(`[codex] Removed agent-coding-guardrails hooks from ${hooksFile}`);
    return;
  }

  const injectScript = path.join(REPO_ROOT, 'src', 'adapters', 'codex-inject.mjs');
  const stopScript = path.join(REPO_ROOT, 'src', 'adapters', 'codex-stop.mjs');
  const data = readJsonSafe(hooksFile, { hooks: {} });
  data.hooks = data.hooks || {};

  data.hooks.UserPromptSubmit = mergeArrayHookEvent(data.hooks.UserPromptSubmit, {
    hooks: [
      {
        type: 'command',
        command: buildHookCommand(nodeBin, injectScript, platform),
        timeout: 10,
        statusMessage: 'Injecting coding guardrails card on demand',
      },
    ],
  });

  data.hooks.Stop = mergeArrayHookEvent(data.hooks.Stop, {
    hooks: [
      {
        type: 'command',
        command: buildHookCommand(nodeBin, stopScript, platform),
        timeout: 10,
        statusMessage: 'Checking coding guardrails on modified diff',
      },
    ],
  });

  backupAndWriteJson(hooksFile, data);
  console.log(`[codex] Registered UserPromptSubmit + Stop hooks in ${hooksFile}`);
}

function installAntigravity(homeDir, nodeBin, platform, uninstall) {
  const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'agent-coding-guardrails');
  if (uninstall) {
    if (fs.existsSync(pluginDir)) {
      fs.rmSync(pluginDir, { recursive: true, force: true });
      console.log(`[antigravity] Removed plugin directory ${pluginDir}`);
    } else {
      console.log('[antigravity] Plugin directory not found, nothing to remove.');
    }
    return;
  }

  const adapterScript = path.join(REPO_ROOT, 'src', 'adapters', 'antigravity.mjs');
  fs.mkdirSync(pluginDir, { recursive: true });

  const pluginJson = {
    name: 'agent-coding-guardrails',
    displayName: 'Agent Coding Guardrails',
    version: '0.1.3',
    description:
      'On-demand coding guardrail cards, compaction-aware re-injection with read-rule index, and stop-time deterministic diff checks.',
  };

  const cmd = buildHookCommand(nodeBin, adapterScript, platform);
  const hooksJson = {
    'agent-coding-guardrails': {
      PreInvocation: [{ type: 'command', command: cmd, timeout: 10 }],
      Stop: [{ type: 'command', command: cmd, timeout: 10 }],
    },
  };

  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n');
  fs.writeFileSync(path.join(pluginDir, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n');
  console.log(`[antigravity] Installed native plugin in ${pluginDir}`);
}

function installClaude(homeDir, nodeBin, platform, uninstall) {
  const settingsFile = path.join(homeDir, '.claude', 'settings.json');
  if (uninstall) {
    if (!fs.existsSync(settingsFile)) {
      console.log('[claude] settings.json not found, nothing to remove.');
      return;
    }
    const data = readJsonSafe(settingsFile, {});
    if (data.hooks?.UserPromptSubmit) data.hooks.UserPromptSubmit = stripArrayHookEvent(data.hooks.UserPromptSubmit);
    if (data.hooks?.Stop) data.hooks.Stop = stripArrayHookEvent(data.hooks.Stop);
    backupAndWriteJson(settingsFile, data);
    console.log(`[claude] Removed agent-coding-guardrails hooks from ${settingsFile}`);
    return;
  }

  const adapterScript = path.join(REPO_ROOT, 'src', 'adapters', 'claude-code.mjs');
  const data = readJsonSafe(settingsFile, {});
  data.hooks = data.hooks || {};

  const cmd = buildHookCommand(nodeBin, adapterScript, platform);
  data.hooks.UserPromptSubmit = mergeArrayHookEvent(data.hooks.UserPromptSubmit, {
    hooks: [{ type: 'command', command: cmd, timeout: 10 }],
  });
  data.hooks.Stop = mergeArrayHookEvent(data.hooks.Stop, {
    hooks: [{ type: 'command', command: cmd, timeout: 10 }],
  });

  backupAndWriteJson(settingsFile, data);
  console.log(`[claude] Registered UserPromptSubmit + Stop hooks in ${settingsFile}`);
}

function runDoctor(homeDir, repo) {
  const defaultConfigFile = path.join(homeDir, '.config', 'agent-coding-guardrails', 'config.json');
  const configFile = process.env.AGENT_GUARDRAILS_CONFIG
    ? resolveConfigRelativePath(process.env.AGENT_GUARDRAILS_CONFIG, undefined, homeDir)
    : defaultConfigFile;
  console.log(`Node binary: ${process.execPath} (${process.version})`);
  console.log(`Config file: ${configFile} -> ${fs.existsSync(configFile) ? 'OK' : 'MISSING'}`);

  let profiles;
  let scopeRe;
  if (fs.existsSync(configFile)) {
    try {
      const cfg = loadConfig(configFile, (message) => console.log(`  Warning: ${message}`), homeDir);
      if (!cfg) throw new Error('Expected a readable config with a profiles array');
      console.log(`State dir: ${resolveStateDir({ config: cfg })}`);
      for (const p of cfg.profiles || []) {
        const card = resolveConfigRelativePath(p.cardPath, configFile, homeDir);
        console.log(`  Profile [${p.id}] card: ${card} -> ${card && fs.existsSync(card) ? 'OK' : 'MISSING'}`);
      }
      profiles = cfg.profiles;
      scopeRe = compileRegex(cfg.workspaceScopePattern);
    } catch (err) {
      console.log(`  Config JSON error: ${err.message}`);
    }
  }

  const codexFile = path.join(homeDir, '.codex', 'hooks.json');
  const codexRegistered = fs.existsSync(codexFile) && fs.readFileSync(codexFile, 'utf8').includes('codex-inject.mjs');
  console.log(`Codex hooks: ${codexRegistered ? 'INSTALLED' : 'NOT INSTALLED'}`);

  const agyFile = path.join(homeDir, '.gemini', 'config', 'plugins', 'agent-coding-guardrails', 'hooks.json');
  console.log(`Antigravity plugin: ${fs.existsSync(agyFile) ? 'INSTALLED' : 'NOT INSTALLED'}`);

  const claudeFile = path.join(homeDir, '.claude', 'settings.json');
  const claudeRegistered = fs.existsSync(claudeFile) && fs.readFileSync(claudeFile, 'utf8').includes('claude-code.mjs');
  console.log(`Claude Code hooks: ${claudeRegistered ? 'INSTALLED' : 'NOT INSTALLED'}`);

  if (repo) {
    if (!profiles) {
      console.error('Cannot check Stop profiles without a valid config.');
      process.exitCode = 1;
      return;
    }
    clearGitLocalEnv();
    const root = gitRoot(repo);
    if (!root) {
      console.error(`Cannot resolve a Git root for ${repo}.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Git root: ${root}`);
    if (!matchesWorkspaceScope(root, scopeRe)) {
      console.log('Stop profiles: OUT OF SCOPE. This Git root is excluded by workspaceScopePattern.');
      process.exitCode = 1;
      return;
    }
    const matches = matchRepoProfiles(root, profiles);
    if (matches.length) {
      console.log(`Stop profiles: ${matches.map((p) => p.id).join(', ')}`);
    } else {
      console.log('Stop profiles: NO MATCH. Diff checks, including staged .env checks, will not run here.');
      console.log('Use detectFiles or set repoPathPattern in the intended profile. Example for this Git root:');
      const literal = toPosixPath(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      console.log(JSON.stringify({ repoPathPattern: `^${literal}$` }));
      process.exitCode = 1;
    }
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.doctor && !args.target)) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  if (args.doctor) {
    runDoctor(args.home, args.repo);
    return;
  }

  if (args.repo) {
    console.error('Use --repo with --doctor to check a repository without installing hooks.');
    process.exitCode = 1;
    return;
  }

  const targets =
    args.target === 'all' ? ['codex', 'antigravity', 'claude'] : [args.target];
  const valid = new Set(['codex', 'antigravity', 'claude']);
  for (const t of targets) {
    if (!valid.has(t)) {
      console.error(`Unknown target: ${t}. Use codex, antigravity, claude, or all.`);
      process.exit(1);
    }
  }

  if (!args.uninstall) {
    ensureUserConfig(args.home);
  }

  for (const t of targets) {
    if (t === 'codex') installCodex(args.home, args.nodeBin, args.platform, args.uninstall);
    if (t === 'antigravity') installAntigravity(args.home, args.nodeBin, args.platform, args.uninstall);
    if (t === 'claude') installClaude(args.home, args.nodeBin, args.platform, args.uninstall);
  }
  if (!args.uninstall) {
    console.log('Diff checks require a matching Stop profile. Verify your project with:');
    console.log('  node src/install.mjs --doctor --repo /path/to/your/project');
  }
}

main();
