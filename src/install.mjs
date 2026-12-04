#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function quoteSingle(p) {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function parseArgs(argv) {
  const args = { target: '', uninstall: false, doctor: false, home: os.homedir(), nodeBin: process.execPath };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) {
      args.target = argv[++i].toLowerCase();
    } else if (a === '--home' && argv[i + 1]) {
      args.home = path.resolve(argv[++i]);
    } else if (a === '--node' && argv[i + 1]) {
      args.nodeBin = argv[++i];
    } else if (a === '--uninstall') {
      args.uninstall = true;
    } else if (a === '--doctor') {
      args.doctor = true;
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
  node src/install.mjs --doctor

Options:
  --target <name>   Host to configure: codex, antigravity, claude, or all
  --uninstall       Remove hooks registered by agent-coding-guardrails (keeps your config/cards)
  --doctor          Check config, guardrail cards, and host hook registration
  --node <path>     Override Node binary path (defaults to current process.execPath)
  --home <path>     Override home directory (useful for isolated testing)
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

function isManagedCommand(cmd) {
  return typeof cmd === 'string' && cmd.includes('agent-coding-guardrails/src/adapters/');
}

function mergeArrayHookEvent(eventList, newEntry) {
  const cleaned = (Array.isArray(eventList) ? eventList : []).filter((group) => {
    const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
    return !hooks.some((h) => isManagedCommand(h?.command));
  });
  cleaned.push(newEntry);
  return cleaned;
}

function stripArrayHookEvent(eventList) {
  return (Array.isArray(eventList) ? eventList : []).filter((group) => {
    const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
    return !hooks.some((h) => isManagedCommand(h?.command));
  });
}

function installCodex(homeDir, nodeBin, uninstall) {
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
        command: `${quoteSingle(nodeBin)} ${quoteSingle(injectScript)}`,
        timeout: 10,
        statusMessage: 'Injecting coding guardrails card on demand',
      },
    ],
  });

  data.hooks.Stop = mergeArrayHookEvent(data.hooks.Stop, {
    hooks: [
      {
        type: 'command',
        command: `${quoteSingle(nodeBin)} ${quoteSingle(stopScript)}`,
        timeout: 10,
        statusMessage: 'Checking coding guardrails on modified diff',
      },
    ],
  });

  backupAndWriteJson(hooksFile, data);
  console.log(`[codex] Registered UserPromptSubmit + Stop hooks in ${hooksFile}`);
}

function installAntigravity(homeDir, nodeBin, uninstall) {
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
    version: '0.1.0',
    description:
      'On-demand coding guardrail cards, compaction-aware re-injection with read-rule index, and stop-time deterministic diff checks.',
  };

  const cmd = `${quoteSingle(nodeBin)} ${quoteSingle(adapterScript)}`;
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

function installClaude(homeDir, nodeBin, uninstall) {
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

  const cmd = `${quoteSingle(nodeBin)} ${quoteSingle(adapterScript)}`;
  data.hooks.UserPromptSubmit = mergeArrayHookEvent(data.hooks.UserPromptSubmit, {
    hooks: [{ type: 'command', command: cmd, timeout: 10 }],
  });
  data.hooks.Stop = mergeArrayHookEvent(data.hooks.Stop, {
    hooks: [{ type: 'command', command: cmd, timeout: 10 }],
  });

  backupAndWriteJson(settingsFile, data);
  console.log(`[claude] Registered UserPromptSubmit + Stop hooks in ${settingsFile}`);
}

function runDoctor(homeDir) {
  const configFile = path.join(homeDir, '.config', 'agent-coding-guardrails', 'config.json');
  console.log(`Node binary: ${process.execPath} (${process.version})`);
  console.log(`Config file: ${configFile} -> ${fs.existsSync(configFile) ? 'OK' : 'MISSING'}`);

  if (fs.existsSync(configFile)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      for (const p of cfg.profiles || []) {
        const card = typeof p.cardPath === 'string' && p.cardPath.startsWith('~/')
          ? path.join(homeDir, p.cardPath.slice(2))
          : p.cardPath;
        console.log(`  Profile [${p.id}] card: ${card} -> ${card && fs.existsSync(card) ? 'OK' : 'MISSING'}`);
      }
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
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.doctor && !args.target)) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  if (args.doctor) {
    runDoctor(args.home);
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
    if (t === 'codex') installCodex(args.home, args.nodeBin, args.uninstall);
    if (t === 'antigravity') installAntigravity(args.home, args.nodeBin, args.uninstall);
    if (t === 'claude') installClaude(args.home, args.nodeBin, args.uninstall);
  }
}

main();
