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

function backupAndWriteJson(filePath, data, backupDir = path.dirname(filePath)) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = JSON.stringify(data, null, 2) + '\n';
  if (fs.existsSync(filePath)) {
    if (fs.readFileSync(filePath, 'utf8') === text) return;
    fs.mkdirSync(backupDir, { recursive: true });
    const backup = path.join(backupDir, `${path.basename(filePath)}.bak.${Date.now()}`);
    fs.copyFileSync(filePath, backup);
  }
  fs.writeFileSync(filePath, text);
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

function isManagedCommand(command, adapter) {
  if (typeof command !== 'string') return false;
  // Match the adapter argument, not another project's script with the same filename.
  const args = command.trim().match(/^(?:"[^"]+"|'(?:[^']|'\\'')+'|(?:\S*[\\/])?node(?:\.exe)?)\s+(.+)$/i);
  if (!args) return false;
  const file = toPosixPath(args[1].replace(/^(['"])(.*)\1$/, '$2').replaceAll("'\\''", "'"));
  const suffix = `/src/adapters/${adapter}.mjs`;
  return file === toPosixPath(REPO_ROOT) + suffix || file.endsWith('/agent-coding-guardrails' + suffix);
}

function managedFields(hook, adapter) {
  return ['command', 'commandWindows'].filter((field) => isManagedCommand(hook?.[field], adapter));
}

// Keep existing positions (including Codex trust keys) and only remove our own commands.
function updateHookEvent(events, event, adapter, replacement) {
  const flat = adapter === 'antigravity';
  const matcher = event === 'SessionStart' ? '^compact$' : undefined;
  const groups = flat ? [{ hooks: events[event] || [] }] : events[event] || [];
  let installed = false;
  const updated = [];
  for (const group of groups) {
    if (!group.hooks?.length || (matcher && group.matcher !== matcher && group.matcher !== 'compact')) {
      updated.push(group);
      continue;
    }
    const hooks = [];
    for (const hook of group.hooks) {
      const fields = managedFields(hook, adapter);
      if (!fields.length) {
        hooks.push(hook);
      } else if (replacement && !installed) {
        const updatedHook = { ...hook };
        for (const field of fields) updatedHook[field] = replacement.command;
        hooks.push(updatedHook);
        installed = true;
      } else {
        const remaining = { ...hook };
        for (const field of fields) delete remaining[field];
        if (remaining.command || remaining.commandWindows) hooks.push(remaining);
      }
    }
    if (hooks.length) updated.push({ ...group, hooks });
  }
  if (replacement && !installed) updated.push({ matcher, hooks: [replacement] });
  const result = flat ? updated.flatMap((g) => g.hooks) : updated;
  if (result.length) events[event] = result;
  else delete events[event];
}

function installSessionHooks(host, homeDir, nodeBin, platform, uninstall) {
  const codex = host === 'codex';
  const file = codex ? path.join(homeDir, '.codex', 'hooks.json') : path.join(homeDir, '.claude', 'settings.json');
  if (uninstall && !fs.existsSync(file)) return;
  const data = readJsonSafe(file, {});
  data.hooks ||= {};
  for (const event of ['UserPromptSubmit', 'Stop', 'SessionStart']) {
    const adapter = codex ? (event === 'Stop' ? 'codex-stop' : 'codex-inject') : 'claude-code';
    const script = path.join(REPO_ROOT, 'src', 'adapters', adapter + '.mjs');
    const hook = { type: 'command', command: buildHookCommand(nodeBin, script, platform), timeout: 10 };
    if (codex) {
      hook.statusMessage = {
        UserPromptSubmit: 'Injecting coding guardrails card on demand',
        Stop: 'Checking coding guardrails on modified diff',
        SessionStart: 'Restoring coding guardrails after compaction',
      }[event];
      if (event === 'SessionStart') hook.additionalContextLimit = 5000;
    }
    updateHookEvent(data.hooks, event, adapter, uninstall ? null : hook);
  }
  backupAndWriteJson(file, data);
  console.log(`[${host}] ${uninstall ? 'Removed' : 'Registered'} UserPromptSubmit + SessionStart (compact) + Stop in ${file}`);
  if (codex && !uninstall) console.log('[codex] Review new or changed hooks in /hooks before use.');
}

function installAntigravity(homeDir, nodeBin, platform, uninstall) {
  const name = 'agent-coding-guardrails';
  const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', name);
  const manifestFile = path.join(pluginDir, 'plugin.json');
  const hooksFile = path.join(pluginDir, 'hooks.json');
  const backupDir = path.join(homeDir, '.config', name, 'backups', 'antigravity');
  if (uninstall && !fs.existsSync(hooksFile)) return;
  const manifest = readJsonSafe(manifestFile, {});
  const hooks = readJsonSafe(hooksFile, {});
  const defaults = {
    name,
    displayName: 'Agent Coding Guardrails',
    description:
      'On-demand coding guardrail cards, compaction-aware re-injection with read-rule index, and stop-time deterministic diff checks.',
  };

  const script = path.join(REPO_ROOT, 'src', 'adapters', 'antigravity.mjs');
  const hook = { type: 'command', command: buildHookCommand(nodeBin, script, platform), timeout: 10 };
  const events = hooks[name] || {};
  for (const event of ['PreInvocation', 'Stop']) {
    updateHookEvent(events, event, 'antigravity', uninstall ? null : hook);
  }
  if (Object.keys(events).length) hooks[name] = events;
  else delete hooks[name];

  if (!uninstall) {
    const { version } = readJsonSafe(path.join(REPO_ROOT, 'package.json'));
    backupAndWriteJson(manifestFile, { ...defaults, ...manifest, version }, backupDir);
  }
  if (Object.keys(hooks).length) {
    backupAndWriteJson(hooksFile, hooks, backupDir);
  } else {
    fs.unlinkSync(hooksFile);
    const customized = Object.entries(manifest).some(([key, value]) => key !== 'version' && defaults[key] !== value);
    if (fs.existsSync(manifestFile) && !customized) fs.unlinkSync(manifestFile);
    if (!fs.readdirSync(pluginDir).length) fs.rmdirSync(pluginDir);
  }
  console.log(`[antigravity] ${uninstall ? 'Removed' : 'Installed'} guardrail hooks in ${pluginDir}`);
}

function reportHooks(label, file, key, expected) {
  let groups;
  try {
    groups = readJsonSafe(file, {})[key];
  } catch (err) {
    console.log(`${label}: INVALID (${err.name} in ${file})`);
    return;
  }
  const missing = [];
  for (const [event, adapter] of Object.entries(expected)) {
    const entries = groups?.[event] || [];
    if (!Array.isArray(entries)) {
      console.log(`${label}: INVALID (expected an array for ${event})`);
      return;
    }
    const handlers = adapter === 'antigravity' ? entries : entries
      .filter((g) => event !== 'SessionStart' || ['compact', '^compact$'].includes(g?.matcher))
      .flatMap((g) => g?.hooks);
    if (!handlers.some((h) => managedFields(h, adapter).length)) {
      missing.push(event === 'SessionStart' ? 'SessionStart (compact)' : event);
    }
  }
  const status = !missing.length ? 'INSTALLED' : missing.length === Object.keys(expected).length ? 'NOT INSTALLED' : 'PARTIAL';
  console.log(`${label}: ${status}${status === 'PARTIAL' ? ` (missing: ${missing.join(', ')})` : ''}`);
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

  reportHooks('Codex hooks', path.join(homeDir, '.codex', 'hooks.json'), 'hooks', {
    UserPromptSubmit: 'codex-inject', SessionStart: 'codex-inject', Stop: 'codex-stop',
  });
  const agyFile = path.join(homeDir, '.gemini', 'config', 'plugins', 'agent-coding-guardrails', 'hooks.json');
  reportHooks('Antigravity plugin', agyFile, 'agent-coding-guardrails', {
    PreInvocation: 'antigravity', Stop: 'antigravity',
  });
  reportHooks('Claude Code hooks', path.join(homeDir, '.claude', 'settings.json'), 'hooks', {
    UserPromptSubmit: 'claude-code', SessionStart: 'claude-code', Stop: 'claude-code',
  });
  console.log('Registration only. Check trust and runtime delivery in your host.');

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
    if (t === 'antigravity') installAntigravity(args.home, args.nodeBin, args.platform, args.uninstall);
    else installSessionHooks(t, args.home, args.nodeBin, args.platform, args.uninstall);
  }
  if (!args.uninstall) {
    console.log('Diff checks require a matching Stop profile. Verify your project with:');
    console.log('  node src/install.mjs --doctor --repo /path/to/your/project');
  }
}

main();
