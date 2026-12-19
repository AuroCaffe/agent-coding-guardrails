# AI Agent Auto-Install & Customization Guide

Follow these steps when a user asks you to install or configure `agent-coding-guardrails` on their machine.

## 1. Clone (or Update) the Repository

Clone to a clean personal directory (for example `~/tools/agent-coding-guardrails` or the user's preferred folder):

```bash
git clone https://github.com/AuroCaffe/agent-coding-guardrails.git ~/tools/agent-coding-guardrails
cd ~/tools/agent-coding-guardrails
```

Requires Node.js `>= 18.0.0` (zero external npm packages; do not run `npm install`).

## 2. Detect Installed Hosts

Check which hosts exist on the user's machine before choosing `--target`:
- `~/.codex` -> `codex`
- `~/.gemini/config/plugins` -> `antigravity`
- `~/.claude` -> `claude`

## 3. Run the Safe Installer

Run `src/install.mjs` using the user's preferred Node binary (the installer automatically records `process.execPath` as an absolute path so desktop apps work even without shell `PATH`):

```bash
node src/install.mjs --target <codex|antigravity|claude|all>
```

The installer:
- Never overwrites an existing `~/.config/agent-coding-guardrails/config.json` or custom card files;
- Backs up existing `~/.codex/hooks.json` or `~/.claude/settings.json` before idempotent incremental merging;
- Installs Antigravity as an isolated native plugin under `~/.gemini/config/plugins/agent-coding-guardrails/`.

For upgrades, rerun the installer in the original checkout to add the compact event. Preserve existing cards, profile files and user settings. Only customize rules when the user requests rule changes. Ask the user to review new Codex definitions in `/hooks`. Never modify their trust records.

## 4. Customize for the User's Repositories

Ask or inspect the user's workspace names and tech stack, then update `~/.config/agent-coding-guardrails/config.json`:
1. Set each profile's `repoPathPattern` to match the user's repository / worktree directory names.
2. Adjust `promptPattern`, `rulePathPatterns`, and `stopChecks` (keep only deterministic, near-zero false-positive rules in `stopChecks`).
3. Tailor the concise (~20–30 line) Markdown cards under `~/.config/agent-coding-guardrails/cards/`.

## 5. Verify

Always run both commands and report their results:

```bash
npm test
node src/install.mjs --doctor
```

The doctor checks registration. A `PARTIAL` result lists missing events. Verify runtime delivery separately by checking the first continuation after compaction and the next ordinary prompt for duplicates.

To cleanly revert at any time:

```bash
node src/install.mjs --target <target> --uninstall
```
