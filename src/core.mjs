import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.config', 'agent-coding-guardrails');
export const DEFAULT_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'config.json');
export const DEFAULT_STATE_DIR = path.join(DEFAULT_CONFIG_DIR, 'state');

const DEFAULT_CODING_INTENT_RE =
  /(写代码|改代码|修改|修复|实现|重构|开发|提交|commit|审查|评审|检视|\bdiff\b|\bmr\b|\bpr\b|\bbug\b|\bfix\b|\bfeat\b|lint|typecheck|单测|测试|review|refactor|implement|patch)/i;
const REVIEW_INTENT_RE = /(审查|评审|检视|\breview\b|\bmr\b|\bpr\b|\bdiff\b)/i;
const DEFAULT_ADVISORY_ONLY_RE = /(建议吗|怎么样|有没有冲突|what do you think|should we|explain only)/i;
const DEFAULT_NON_CODE_TARGET_RE = /(hooks\.json|AGENTS\.md|CLAUDE\.md|GEMINI\.md|guardrails\.config)/i;

// Matches Windows drive paths (including 8.3 short paths with `~`, e.g. C:\Users\ADMINI~1\...)
// and Unix absolute paths (also allowing `~` and Unicode characters).
const ABS_PATH_RE =
  /(?:[A-Za-z]:[\\/][^\s"'`<>{}|*?,;()[\]]+|(?<![A-Za-z0-9_:])\/[A-Za-z0-9._~+\-\u4e00-\u9fa5]+(?:\/[A-Za-z0-9._~+\-\u4e00-\u9fa5]+)+)/g;

export function toPosixPath(filePath) {
  return typeof filePath === 'string' ? filePath.replace(/\\/g, '/') : '';
}

export function expandHome(filePath, homeDir = os.homedir()) {
  if (typeof filePath !== 'string' || !filePath) return '';
  if (filePath === '~') return homeDir;
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(homeDir, filePath.slice(2));
  }
  return filePath;
}

export function resolveConfigRelativePath(rawPath, configPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const expanded = expandHome(rawPath.trim(), homeDir);
  if (path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) {
    return expanded;
  }
  if (configPath) {
    return path.resolve(path.dirname(configPath), expanded);
  }
  return path.resolve(expanded);
}

export function resolveStateDir({ stateDir, config } = {}) {
  if (typeof stateDir === 'string' && stateDir.trim()) {
    return expandHome(stateDir.trim());
  }
  if (typeof process.env.AGENT_GUARDRAILS_STATE_DIR === 'string' && process.env.AGENT_GUARDRAILS_STATE_DIR.trim()) {
    return expandHome(process.env.AGENT_GUARDRAILS_STATE_DIR.trim());
  }
  if (typeof config?.stateDir === 'string' && config.stateDir.trim()) {
    return resolveConfigRelativePath(config.stateDir, config._configPath);
  }
  if (typeof config?._configPath === 'string' && config._configPath.trim()) {
    return path.join(path.dirname(path.resolve(config._configPath)), 'state');
  }
  return path.join(os.homedir(), '.config', 'agent-coding-guardrails', 'state');
}

export function extractAbsolutePaths(text) {
  if (!text || typeof text !== 'string') return [];
  // Normalize JSON-escaped Windows backslashes (e.g. C:\\Users\\Alice\\repo) into single backslashes
  const normalized = text.replace(/([A-Za-z]:)\\\\/g, '$1\\').replace(/\\\\(?=[A-Za-z0-9._~+\-\u4e00-\u9fa5])/g, '\\');
  const matches = normalized.match(ABS_PATH_RE);
  if (!matches) return [];
  return matches.map((m) => m.replace(/[.,;:)\]}]+$/, '')).filter(Boolean);
}

export function sanitizeId(id) {
  const safe = String(id || 'default').replace(/[^A-Za-z0-9._:-]/g, '_');
  return safe.slice(0, 120) || 'default';
}

export function compileRegex(pattern, flags = 'i') {
  if (!pattern || typeof pattern !== 'string') return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function invalidProfileField(profile) {
  if (typeof profile?.id !== 'string' || !profile.id.trim()) return 'id';
  if (profile.requiredFiles) {
    if (!Array.isArray(profile.requiredFiles) || profile.requiredFiles.some((file) => typeof file !== 'string')) {
      return 'requiredFiles';
    }
  }
  for (const key of ['repoPathPattern', 'promptPattern']) {
    if (key in profile && !compileRegex(profile[key])) return key;
  }
  if ('rulePathPatterns' in profile) {
    const patterns = profile.rulePathPatterns;
    if (!Array.isArray(patterns) || patterns.some((pattern) => !compileRegex(pattern))) return 'rulePathPatterns';
  }
  for (const key of ['forbiddenFilePatterns', 'forbiddenStagedPatterns', 'addedLineRules']) {
    const rules = profile.stopChecks?.[key];
    if (rules === undefined) continue;
    if (!Array.isArray(rules)) return `stopChecks.${key}`;
    for (const [index, rule] of rules.entries()) {
      const field = `stopChecks.${key}[${index}]`;
      if (!compileRegex(rule?.pattern, key === 'addedLineRules' ? '' : 'i')) return `${field}.pattern`;
      if (key === 'addedLineRules') {
        for (const filter of ['filePattern', 'repoFilterPattern']) {
          if (filter in rule && !compileRegex(rule[filter])) return `${field}.${filter}`;
        }
      }
    }
  }
  return null;
}

function appendProfiles(dir, profiles, warn) {
  if (!fs.existsSync(dir)) return;
  let names;
  try {
    names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    warn(`Cannot read ${dir}`);
    return;
  }

  const ids = new Set(profiles.map((p) => p?.id));
  for (const name of names) {
    const data = loadJson(path.join(dir, name), null);
    const entries = Array.isArray(data?.profiles) ? data.profiles : [data];
    for (const profile of entries) {
      const invalidField = invalidProfileField(profile);
      if (invalidField) {
        warn(`Skipping invalid profile in ${name}: ${invalidField}`);
      } else if (ids.has(profile.id)) {
        warn(`Skipping duplicate profile [${profile.id}] in ${name}`);
      } else {
        ids.add(profile.id);
        profiles.push(profile);
      }
    }
  }
}

export function loadConfig(explicitPath, warn = () => {}, homeDir = os.homedir()) {
  const defaultPath = path.join(homeDir, '.config', 'agent-coding-guardrails', 'config.json');
  const rawPath = explicitPath || process.env.AGENT_GUARDRAILS_CONFIG || defaultPath;
  const configPath = path.resolve(expandHome(rawPath, homeDir));
  if (!configPath || !fs.existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.profiles)) {
      return null;
    }
    // A custom config may live alongside files controlled by a checkout.
    const dir = parsed.profilesDir === undefined && configPath === defaultPath
      ? path.join(path.dirname(configPath), 'profiles.d')
      : resolveConfigRelativePath(parsed.profilesDir, configPath, homeDir);
    if (dir) appendProfiles(dir, parsed.profiles, warn);
    return { ...parsed, _configPath: configPath };
  } catch {
    return null;
  }
}

function loadJson(filePath, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2));
  } catch {
    // fail-open on state persistence errors
  }
}

function runGit(repoDir, args) {
  try {
    return execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

function hasPhpCli() {
  try {
    execFileSync('php', ['-v'], { stdio: 'ignore', timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

function compactionRegexForHost(host) {
  if (host === 'antigravity') return /"type"\s*:\s*"CHECKPOINT"/g;
  if (host === 'claude') return /"(?:subtype|type)"\s*:\s*"(?:compact_boundary|compacted)"/g;
  return /"type"\s*:\s*"compacted"/g;
}

// Record the command's target, excluding paths in other commands or commit messages.
function collectGitWrites(command, workdir, edits, commits) {
  if (typeof command !== 'string') return;
  let dir = workdir || '.';
  for (const part of command.split(/&&|\|\||[;\n]/)) {
    const cd = part.match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*$/);
    if (cd) {
      const target = cd[1].replace(/^["']|["']$/g, '');
      dir = path.isAbsolute(target) ? target : path.join(dir, target);
      continue;
    }
    const git = part.match(/^\s*git\s+(?:-C\s+("[^"]+"|'[^']+'|\S+)\s+)?(add|commit)(?:\s|$)/);
    if (!git) continue;
    const target = git[1] ? git[1].replace(/^["']|["']$/g, '') : '.';
    const repo = path.isAbsolute(target) ? target : path.join(dir, target);
    edits.push(repo);
    if (git[2] === 'commit') commits.add(repo);
  }
}

function collectTranscriptLine(line, host, texts, edits, commits) {
  if (host === 'antigravity') {
    if (!line.includes('"tool_calls"') && !line.includes('"CHECKPOINT"')) return;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'CHECKPOINT' && Number.isInteger(obj.step_index)) {
        return `${obj.step_index}:${obj.created_at || ''}`;
      }
      for (const tc of obj?.tool_calls || []) {
        const name = String(tc?.name || '');
        const args = tc?.args ?? tc?.arguments;
        if (!args) continue;
        const collected = [];
        if (typeof args === 'string') {
          collected.push(args);
        } else {
          for (const val of Object.values(args)) {
            if (typeof val === 'string') {
              collected.push(val.replace(/^"|"$/g, ''));
            } else {
              collected.push(JSON.stringify(val));
            }
          }
        }
        const joined = collected.join('\n');
        texts.push(joined);
        if (name === 'edit_file' || name === 'write_file') {
          edits.push(typeof args.Path === 'string' ? args.Path.replace(/^"|"$/g, '') : joined);
        } else if (name === 'run_command') {
          collectGitWrites(args.CommandLine || joined, args.Cwd, edits, commits);
        }
      }
    } catch {
      texts.push(line);
    }
    return;
  }

  if (host === 'claude') {
    if (!line.includes('"tool_use"')) return;
    try {
      const obj = JSON.parse(line);
      const blocks = Array.isArray(obj?.message?.content)
        ? obj.message.content
        : Array.isArray(obj?.content)
          ? obj.content
          : [];
      for (const block of blocks) {
        if (block?.type !== 'tool_use') continue;
        const name = String(block?.name || '');
        const raw = typeof block?.input === 'string' ? block.input : JSON.stringify(block?.input || {});
        texts.push(raw);
        if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/i.test(name)) {
          edits.push(block.input?.file_path || block.input?.notebook_path || raw);
        } else if (name === 'Bash') {
          collectGitWrites(block.input?.command || raw, block.input?.cwd, edits, commits);
        }
      }
    } catch {
      texts.push(line);
    }
    return;
  }

  // Default: Codex transcript format
  if (!line.includes('"function_call"') && !line.includes('"custom_tool_call"')) {
    return;
  }
  try {
    const obj = JSON.parse(line);
    const pl = obj?.payload;
    const name = String(pl?.name || '');
    const rawArg = pl?.arguments ?? pl?.input ?? '';
    let args = rawArg;
    if (typeof rawArg === 'string') {
      try {
        args = JSON.parse(rawArg);
      } catch {
        // Custom tool calls can contain a plain-text patch.
      }
    }
    texts.push(typeof args === 'string' ? args : JSON.stringify(args));
    const input = typeof args === 'string' ? args : args?.cmd || args?.command || args?.input || args?.patch;
    if (typeof input === 'string' && (name === 'apply_patch' || input.includes('*** Begin Patch'))) {
      for (const target of input.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) {
        edits.push(args.workdir && !path.isAbsolute(target[1]) ? path.join(args.workdir, target[1]) : target[1]);
      }
    } else if (/^(?:edit|write)(?:_file)?$/i.test(name)) {
      edits.push(args.file_path || args.path || input);
    } else {
      collectGitWrites(input, args?.workdir, edits, commits);
    }
  } catch {
    texts.push(line);
  }
}

export function readTranscriptInfo(transcriptPath, host = 'codex', maxTailBytes = 512 * 1024) {
  const commits = new Set();
  const empty = { compactedCount: 0, toolTailText: '', editTailText: '', commits };
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return empty;
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return empty;
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const compactRe = compactionRegexForHost(host);
      let compactedCount = 0;
      const chunkSize = 1024 * 1024;
      const buf = Buffer.alloc(chunkSize);
      let carry = '';
      let offset = 0;
      while (offset < stat.size) {
        const toRead = Math.min(chunkSize, stat.size - offset);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        const text = carry + buf.toString('utf8', 0, bytesRead);
        for (const match of text.matchAll(compactRe)) {
          if (match.index + match[0].length > carry.length) compactedCount++;
        }
        carry = text.slice(-40);
        offset += bytesRead;
      }

      const tailBytes = Math.min(maxTailBytes, stat.size);
      const tailBuf = Buffer.alloc(tailBytes);
      fs.readSync(fd, tailBuf, 0, tailBytes, stat.size - tailBytes);
      const rawTail = tailBuf.toString('utf8');
      const allToolTexts = [];
      const editToolTexts = [];

      let checkpointId;
      for (const line of rawTail.split('\n')) {
        const id = collectTranscriptLine(line, host, allToolTexts, editToolTexts, commits);
        if (id) checkpointId = id;
      }

      return {
        compactedCount,
        checkpointId,
        toolTailText: allToolTexts.join('\n'),
        editTailText: editToolTexts.join('\n'),
        commits,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return empty;
  }
}

export function extractReadRulePaths(toolTailText, profiles, maxItems = 8, options = {}) {
  if (!toolTailText) return [];
  const rawPaths = extractAbsolutePaths(toolTailText);
  if (rawPaths.length === 0) return [];

  const ruleRes = [];
  for (const profile of profiles) {
    const patterns = Array.isArray(profile.rulePathPatterns) && profile.rulePathPatterns.length > 0
      ? profile.rulePathPatterns
      : ['/(?:\\.agents|\\.claude|docs)/rules/[A-Za-z0-9._/-]+\\.md$'];
    for (const pat of patterns) {
      const re = compileRegex(pat, 'i');
      if (re) ruleRes.push(re);
    }
  }
  if (ruleRes.length === 0) return [];

  const checkFile =
    typeof options.checkFile === 'function'
      ? options.checkFile
      : (candidate) => {
          if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
          try {
            return fs.realpathSync(candidate);
          } catch {
            return path.resolve(candidate);
          }
        };

  const seenReal = new Set();
  const ordered = [];
  for (let i = rawPaths.length - 1; i >= 0 && ordered.length < maxItems; i -= 1) {
    const candidate = rawPaths[i];
    const posixCandidate = toPosixPath(candidate);
    if (!posixCandidate.toLowerCase().endsWith('.md')) continue;
    if (!ruleRes.some((re) => re.test(posixCandidate))) continue;
    try {
      const resolved = checkFile(candidate);
      if (!resolved) continue;
      const dedupeKey = /^[A-Za-z]:[\\/]/.test(resolved) ? toPosixPath(resolved).toLowerCase() : resolved;
      if (seenReal.has(dedupeKey)) continue;
      seenReal.add(dedupeKey);
      ordered.push(candidate);
    } catch {
      // ignore inaccessible paths
    }
  }
  return ordered.reverse();
}

function buildRuleIndexNotice(rulePaths) {
  if (!rulePaths.length) return '';
  return (
    `[Post-Compaction Read Rules Index (Read On-Demand Only)]\n` +
    `Recently read detailed rule files in this session (details may have been folded during compaction):\n` +
    rulePaths.map((p) => `- ${p}`).join('\n') +
    `\nRe-read only the relevant file(s) before making non-trivial edits that depend on those details. ` +
    `For quick checks, Q&A, running tests, or trivial fixes, the guardrail card above is sufficient.`
  );
}

function matchesRoot(root, profile, repoRe = compileRegex(profile.repoPathPattern, 'i')) {
  if (repoRe?.test(toPosixPath(root))) return true;
  if (!Array.isArray(profile.detectFiles)) return false;
  return profile.detectFiles.some((file) => {
    if (typeof file !== 'string' || !file.trim()) return false;
    const rel = toPosixPath(file);
    if (path.win32.isAbsolute(rel) || /^[a-z]:/i.test(rel) || rel.split('/').includes('..')) return false;
    try {
      return fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.isFile();
    } catch {
      return false;
    }
  });
}

function selectProfiles(profiles, matches, allowFallback = () => true) {
  const matched = profiles.filter((p) => p && p.fallback !== true && matches(p));
  return matched.length ? matched : profiles.filter((p) => p?.fallback === true && allowFallback(p));
}

export function matchesWorkspaceScope(root, scopeRe) {
  return !scopeRe || scopeRe.test(toPosixPath(root));
}

function discoverGitRoots({ cwd, workspacePaths, editTailText, commits, scopeRe }) {
  const roots = new Map();
  const dirs = new Map();
  const addDir = (dir, committed) => {
    if (!dirs.has(dir)) dirs.set(dir, gitRoot(dir));
    const root = dirs.get(dir);
    if (root && matchesWorkspaceScope(root, scopeRe)) {
      roots.set(root, committed || roots.get(root) === true);
    }
  };

  let workspaces = cwd ? [cwd] : [];
  if (cwd) addDir(cwd, commits.has('.'));
  // With multiple workspaces and no active Git cwd, use the edit targets to identify the repository.
  if (!roots.size && workspacePaths.length) {
    workspaces = workspacePaths.filter((dir) => typeof dir === 'string' && dir);
    if (workspaces.length === 1 || !editTailText) {
      for (const dir of workspaces) addDir(dir, commits.has('.'));
    }
  }

  for (const file of editTailText.split('\n').slice(-40)) {
    if (!file || file === '.') continue;
    const paths = path.isAbsolute(file) ? [file] : workspaces.map((dir) => path.resolve(dir, file));
    for (const target of paths) {
      try {
        const stat = fs.statSync(target, { throwIfNoEntry: false });
        if (!stat && paths.length > 1) continue;
        addDir(stat?.isDirectory() ? target : path.dirname(target), commits.has(file));
      } catch {
        // Ignore inaccessible paths from the transcript.
      }
    }
  }
  return roots;
}

export function evaluateInject({
  host = 'codex',
  nativeCompact = false,
  sessionId = 'default',
  cwd = '',
  workspacePaths = [],
  prompt = '',
  transcriptPath = '',
  stateDir,
  config,
}) {
  if (!config || !Array.isArray(config.profiles) || config.profiles.length === 0) {
    return { injectedText: '', matchedProfileIds: [], isCompactedReinject: false };
  }

  const resolvedStateDir = resolveStateDir({ stateDir, config });
  const scopeRe = compileRegex(config.workspaceScopePattern, 'i');

  const codingIntentRe = compileRegex(config.codingIntentPattern, 'i') || DEFAULT_CODING_INTENT_RE;
  const advisoryOnlyRe = compileRegex(config.advisoryOnlyPattern, 'i') || DEFAULT_ADVISORY_ONLY_RE;
  const nonCodeTargetRe = compileRegex(config.nonCodeTargetPattern, 'i') || DEFAULT_NON_CODE_TARGET_RE;

  const safeSession = sanitizeId(sessionId);
  const stateFile = path.join(resolvedStateDir, `${host}-inject-${safeSession}.json`);
  const rawState = loadJson(stateFile, {});
  const state = {
    injected: rawState.injected && typeof rawState.injected === 'object' ? { ...rawState.injected } : {},
    everSeen: rawState.everSeen && typeof rawState.everSeen === 'object' ? { ...rawState.everSeen } : {},
    compactedCount: Number(rawState.compactedCount || 0),
    warnedMissing: rawState.warnedMissing && typeof rawState.warnedMissing === 'object' ? { ...rawState.warnedMissing } : {},
  };

  for (const [k, v] of Object.entries(state.injected)) {
    if (v) state.everSeen[k] = true;
  }

  const { compactedCount, checkpointId, toolTailText, editTailText, commits } = readTranscriptInfo(transcriptPath, host);
  const hadSeenAny = Object.values(state.everSeen).some(Boolean);
  // A host can deliver multiple pending compact events before one continuation.
  // Only collapse events already covered by a jump in the transcript count.
  // A new prompt ends that batch even if it does not match any card.
  if (Number.isSafeInteger(rawState.queuedCompacts) && rawState.queuedCompacts > 0) {
    const covered = nativeCompact && compactedCount > 0 && compactedCount === state.compactedCount;
    if (!nativeCompact || covered) {
      if (covered && rawState.queuedCompacts > 1) rawState.queuedCompacts--;
      else delete rawState.queuedCompacts;
      saveJson(stateFile, rawState);
      if (covered) return { injectedText: '', matchedProfileIds: [], isCompactedReinject: false };
    }
  }
  // A rotated Antigravity transcript can contain the same number of checkpoints.
  const newMarker = checkpointId && rawState.checkpointId
    ? checkpointId !== rawState.checkpointId
    : compactedCount > state.compactedCount;
  const isCompactedReinject = hadSeenAny && (nativeCompact || newMarker);

  const hasCodingIntent = codingIntentRe.test(prompt);
  const targetsNonCodeConfig = nonCodeTargetRe.test(prompt);

  const anyExplicitPromptProfile = config.profiles.some((p) => {
    const pr = compileRegex(p?.promptPattern, 'i');
    return Boolean(pr && pr.test(prompt));
  });

  const restoreOnly = nativeCompact || (advisoryOnlyRe.test(prompt) && !anyExplicitPromptProfile);
  if (restoreOnly && !isCompactedReinject) {
    return { injectedText: '', matchedProfileIds: [], isCompactedReinject: false };
  }

  const canInject = !restoreOnly && (host !== 'antigravity' || hasCodingIntent);
  const needsRoots =
    workspacePaths.length > 0 || editTailText.length > 0 ||
    config.profiles.some((p) => p?.detectFiles?.length || p?.fallback === true || p?.requiredFiles?.length);
  const activeRoots = scopeRe || (canInject && !targetsNonCodeConfig && needsRoots)
    ? [...discoverGitRoots({ cwd, workspacePaths, editTailText, commits, scopeRe }).keys()]
    : [];
  if (scopeRe && !activeRoots.length) {
    return { injectedText: '', matchedProfileIds: [], isCompactedReinject: false };
  }

  const cwdPosix = toPosixPath(cwd);
  const tailPosix = toPosixPath(needsRoots ? editTailText : toolTailText);
  const matchedProfiles = selectProfiles(
    config.profiles,
    (profile) => {
      if (!profile.id || !canInject) return false;
      const promptRe = compileRegex(profile.promptPattern, 'i');
      if (hasCodingIntent && promptRe?.test(prompt)) return true;
      if (targetsNonCodeConfig) return false;
      const repoRe = compileRegex(profile.repoPathPattern, 'i');
      if (!scopeRe && (repoRe?.test(cwdPosix) || (host !== 'antigravity' && repoRe?.test(tailPosix)))) return true;
      return activeRoots.some((root) => matchesRoot(root, profile, repoRe));
    },
    (profile) => profile.id && canInject && !targetsNonCodeConfig && activeRoots.length > 0
  );

  const missingWarnings = [];
  for (const profile of matchedProfiles) {
    if (!Array.isArray(profile.requiredFiles) || !profile.requiredFiles.length) continue;
    const repoRe = compileRegex(profile.repoPathPattern, 'i');
    const warned = Array.isArray(state.warnedMissing[profile.id]) ? state.warnedMissing[profile.id] : [];
    const newMissing = [];
    for (const root of activeRoots) {
      if (profile.fallback !== true && !matchesRoot(root, profile, repoRe)) continue;
      for (const rel of profile.requiredFiles) {
        const full = path.join(root, rel);
        if (!fs.existsSync(full)) {
          const key = `${root}:${rel}`;
          if (!warned.includes(key)) {
            warned.push(key);
            newMissing.push(`- ${root} (missing \`${rel}\`)`);
          }
        }
      }
    }
    if (newMissing.length > 0) {
      state.warnedMissing[profile.id] = warned;
      missingWarnings.push(
        `⚠️ [Guardrails Missing Required Rule/Symlink · ${profile.label || profile.id}]\n` +
          newMissing.join('\n')
      );
    }
  }

  if (isCompactedReinject) {
    // A previously active card is restored independently of this turn's fallback choice.
    for (const profile of config.profiles) {
      if (profile?.id && state.everSeen[profile.id] && !matchedProfiles.includes(profile)) matchedProfiles.push(profile);
    }
    state.injected = {};
    state.warnedMissing = {};
  }

  if (matchedProfiles.length === 0) {
    return { injectedText: '', matchedProfileIds: [], isCompactedReinject: false };
  }

  const sections = [...missingWarnings];
  const hostTag = host === 'antigravity' ? 'Antigravity' : host === 'claude' ? 'Claude Code' : 'Codex';
  const reviewReminder = !nativeCompact && REVIEW_INTENT_RE.test(prompt)
    ? '; for this code review, end with the mandatory 4-point verdict (scope / no speculative fallbacks / reuse / local conventions)'
    : '';
  const reasonTag = isCompactedReinject
    ? `(Context compaction detected — guardrails card re-injected; after code edits, end your reply with \`rules_loaded: <actual cards/rules read>\`${reviewReminder})`
    : `(Coding context detected — guardrails card auto-injected; after code edits, end your reply with \`rules_loaded: <actual cards/rules read>\`${reviewReminder})`;

  for (const profile of matchedProfiles) {
    state.everSeen[profile.id] = true;
    if (state.injected[profile.id]) continue;
    const cardPath = resolveConfigRelativePath(profile.cardPath, config._configPath);
    if (!cardPath || !fs.existsSync(cardPath)) continue;
    try {
      const cardText = fs.readFileSync(cardPath, 'utf8').trim();
      if (!cardText) continue;
      sections.push(`[${hostTag} Hook · ${profile.label || profile.id}] ${reasonTag}\n\n${cardText}`);
      state.injected[profile.id] = true;
    } catch {
      // ignore unreadable card
    }
  }

  if (isCompactedReinject && sections.length > 0) {
    const maxItems = Number(config.maxRuleIndexItems) || 8;
    const rulePaths = extractReadRulePaths(toolTailText, matchedProfiles, maxItems);
    const notice = buildRuleIndexNotice(rulePaths);
    if (notice) sections.push(notice);
  }

  if (nativeCompact && sections.length && compactedCount > state.compactedCount + 1) {
    state.queuedCompacts = compactedCount - state.compactedCount - 1;
  }
  // SessionStart can arrive before the marker is flushed. Consume it ahead of the prompt fallback.
  state.compactedCount = checkpointId ? compactedCount : Math.max(state.compactedCount + Number(nativeCompact), compactedCount);
  state.checkpointId = checkpointId || rawState.checkpointId;
  saveJson(stateFile, state);

  return {
    injectedText: sections.join('\n\n---\n\n'),
    matchedProfileIds: matchedProfiles.map((p) => p.id),
    isCompactedReinject,
  };
}

export function parseAddedLinesFromDiff(diffText) {
  const added = [];
  let currentFile = null;
  let currentLine = 0;

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = toPosixPath(line.slice(6).trim());
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      currentLine = Number(hunk[1]);
      continue;
    }
    if (currentFile && line.startsWith('+') && !line.startsWith('+++')) {
      added.push({ file: currentFile, line: currentLine, content: line.slice(1) });
      currentLine += 1;
    } else if (currentFile && !line.startsWith('-') && !line.startsWith('\\')) {
      currentLine += 1;
    }
  }
  return added;
}

function isTestFile(relPath) {
  return /(?:^|\/)(?:tests?|__tests__|__mocks__)\/|\.(?:spec|test)\.[A-Za-z0-9]+$/i.test(relPath);
}

function isCommentLine(code) {
  const t = code.trim();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('#') || t.startsWith('<!--');
}

function hasRecentCommit(repoRoot, windowSec) {
  const ts = Number(runGit(repoRoot, ['log', '-1', '--format=%ct']).trim());
  if (!Number.isFinite(ts) || ts <= 0) return false;
  return Math.floor(Date.now() / 1000) - ts <= windowSec;
}

// A Git hook can pass the caller's worktree and index to a standalone CLI.
export function clearGitLocalEnv() {
  const localVars = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
  for (const key of localVars.trim().split('\n')) delete process.env[key];
}

export function gitRoot(dir) {
  return runGit(dir, ['rev-parse', '--show-toplevel']).trim();
}

export function matchRepoProfiles(root, profiles) {
  return selectProfiles(profiles, (profile) => matchesRoot(root, profile));
}

function discoverChangedRepos({ cwd, workspacePaths, editTailText, commits, config }) {
  const recentWindowSec = Number(config.recentCommitWindowSec) || 900;
  const scopeRe = compileRegex(config.workspaceScopePattern, 'i');
  const roots = discoverGitRoots({ cwd, workspacePaths, editTailText, commits, scopeRe });
  const repos = [];
  for (const [top, sawGitCommit] of roots) {
    const matchedProfiles = matchRepoProfiles(top, config.profiles);
    if (matchedProfiles.length === 0) continue;

    const status = runGit(top, ['status', '--porcelain=v1']);
    const scanHeadCommit = !status.trim() && sawGitCommit && hasRecentCommit(top, recentWindowSec);
    if (!status.trim() && !scanHeadCommit) continue;

    repos.push({ root: top, profiles: matchedProfiles, status, scanHeadCommit });
  }

  return repos;
}

function checkRepoWithProfiles(repo, globalStopChecks) {
  const diffUnstaged = repo.scanHeadCommit ? '' : runGit(repo.root, ['diff', '-U0', '--no-color']);
  const diffStaged = repo.scanHeadCommit
    ? runGit(repo.root, ['show', '--format=', '-U0', '--no-color', 'HEAD'])
    : runGit(repo.root, ['diff', '--cached', '-U0', '--no-color']);
  const added = [...parseAddedLinesFromDiff(diffUnstaged), ...parseAddedLinesFromDiff(diffStaged)];

  const statusEntries = repo.scanHeadCommit
    ? runGit(repo.root, ['show', '--name-only', '--format=', 'HEAD'])
        .split('\n')
        .map((s) => toPosixPath(s.trim()))
        .filter(Boolean)
        .map((file) => ({ staged: true, file }))
    : repo.status
        .split('\n')
        .filter((s) => s.trim())
        .map((rawLine) => ({ staged: rawLine[0] !== ' ' && rawLine[0] !== '?', file: toPosixPath(rawLine.slice(3).trim()) }));

  const issues = [];
  const seen = new Set();
  const phpFilesToLint = new Set();
  let shouldRunPhpLint = false;

  const pushIssue = (key, msg) => {
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(msg);
  };

  const checkSets = [];
  if (globalStopChecks && typeof globalStopChecks === 'object') {
    checkSets.push({ tag: 'Common', checks: globalStopChecks });
  }
  for (const profile of repo.profiles) {
    if (profile.stopChecks && typeof profile.stopChecks === 'object') {
      checkSets.push({ tag: profile.label || profile.id, checks: profile.stopChecks });
    }
  }

  for (const { tag, checks } of checkSets) {
    if (checks.runPhpLint) shouldRunPhpLint = true;

    for (const rule of checks.forbiddenFilePatterns || []) {
      const re = compileRegex(rule.pattern, 'i');
      if (!re) continue;
      for (const entry of statusEntries) {
        if (re.test(entry.file)) {
          pushIssue(`file:${entry.file}:${rule.pattern}`, `[${tag}] ${rule.message}: ${entry.file}`);
        }
      }
    }

    for (const rule of checks.forbiddenStagedPatterns || []) {
      const re = compileRegex(rule.pattern, 'i');
      if (!re) continue;
      for (const entry of statusEntries) {
        if (entry.staged && re.test(entry.file)) {
          pushIssue(`staged:${entry.file}:${rule.pattern}`, `[${tag}] ${rule.message}: ${entry.file}`);
        }
      }
    }

    for (const rule of checks.addedLineRules || []) {
      if (rule.repoFilterPattern) {
        const repoFilterRe = compileRegex(rule.repoFilterPattern, 'i');
        if (repoFilterRe && !repoFilterRe.test(toPosixPath(repo.root))) continue;
      }
      const fileRe = compileRegex(rule.filePattern, 'i');
      const lineRe = compileRegex(rule.pattern, '');
      if (!lineRe) continue;

      for (const item of added) {
        if (fileRe && !fileRe.test(item.file)) continue;
        if (rule.skipTests && isTestFile(item.file)) continue;
        if (!rule.includeComments && isCommentLine(item.content)) continue;
        const targetText = rule.stripStrings
          ? item.content.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""')
          : item.content;
        if (lineRe.test(targetText)) {
          pushIssue(
            `line:${item.file}:${item.line}:${rule.message}`,
            `[${tag}] ${rule.message}: ${item.file}:${item.line}`
          );
        }
      }
    }
  }

  if (shouldRunPhpLint) {
    for (const item of added) {
      if (/\.php$/i.test(item.file)) phpFilesToLint.add(item.file);
    }
    if (phpFilesToLint.size > 0 && hasPhpCli()) {
      for (const rel of phpFilesToLint) {
        const full = path.join(repo.root, rel);
        if (!fs.existsSync(full)) continue;
        try {
          execFileSync('php', ['-l', full], { stdio: 'pipe', timeout: 3000 });
        } catch (err) {
          const firstLine = String(err.stdout || err.stderr || '').trim().split('\n')[0];
          pushIssue(`phplint:${rel}`, `[PHP Syntax] ${rel}: ${firstLine}`);
        }
      }
    }
  }

  return {
    issues,
    diffFingerprint: `${diffUnstaged}\n---\n${diffStaged}\n${repo.status}`,
  };
}

export function evaluateStop({
  host = 'codex',
  sessionId = 'default',
  cwd = '',
  workspacePaths = [],
  transcriptPath = '',
  stateDir,
  config,
  continuationActive = false,
  terminationReason = '',
}) {
  if (!config || !Array.isArray(config.profiles) || config.profiles.length === 0) {
    return { shouldBlock: false, reason: '' };
  }
  if (continuationActive === true) {
    return { shouldBlock: false, reason: '' };
  }
  if (host === 'antigravity' && terminationReason && terminationReason !== 'NO_TOOL_CALL') {
    return { shouldBlock: false, reason: '' };
  }

  const resolvedStateDir = resolveStateDir({ stateDir, config });
  const { editTailText, commits } = readTranscriptInfo(transcriptPath, host);
  const repos = discoverChangedRepos({ cwd, workspacePaths, editTailText, commits, config });
  if (repos.length === 0) {
    return { shouldBlock: false, reason: '' };
  }

  const allIssues = [];
  const hashParts = [];
  for (const repo of repos) {
    const res = checkRepoWithProfiles(repo, config.globalStopChecks);
    hashParts.push(`${repo.root}\n${res.diffFingerprint}`);
    if (res.issues.length > 0) {
      allIssues.push(
        `Repository ${path.basename(repo.root)} (${repo.root}):\n` +
          res.issues.slice(0, 10).map((s) => `  - ${s}`).join('\n')
      );
    }
  }

  if (allIssues.length === 0) {
    return { shouldBlock: false, reason: '' };
  }

  const diffHash = crypto.createHash('sha256').update(hashParts.join('\n===\n')).digest('hex');
  const stateFile = path.join(resolvedStateDir, `${host}-stop-${sanitizeId(sessionId)}.json`);
  const state = loadJson(stateFile, { lastBlockedHash: '' });
  if (state.lastBlockedHash === diffHash) {
    return { shouldBlock: false, reason: '' };
  }

  saveJson(stateFile, { lastBlockedHash: diffHash });
  const hostTag = host === 'antigravity' ? 'Antigravity' : host === 'claude' ? 'Claude Code' : 'Codex';
  return {
    shouldBlock: true,
    reason:
      `[${hostTag} Guardrails Stop Check] Deterministic guardrail violations detected. ` +
      `Please fix them before finishing (or explain an explicit exemption):\n\n` +
      allIssues.join('\n\n'),
  };
}
