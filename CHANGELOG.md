# Changelog

All notable changes to `agent-coding-guardrails` are documented in this file.

## [v0.1.4] - Unreleased

### Fixed
- Restore active rule cards and their recent rule index before the first continuation after compaction. Codex and Claude Code listen for `SessionStart` with source `compact`. Antigravity restores on the first `PreInvocation` that sees a new checkpoint, including during an advisory turn.
- Keep the prompt fallback for hosts that miss the event. Avoid counting a late marker or a marker on a 1 MiB read boundary twice.
- Upgrade and uninstall only the managed commands. Preserve other handlers in the same group, custom Antigravity plugin fields, and existing cards, profiles and configuration.

### Upgrade
- Rerun `node src/install.mjs --target <host>` in the updated checkout for each installed host. Review new Codex hooks in `/hooks`. Run `node src/install.mjs --doctor` to identify incomplete registrations. No rule migration is needed.

## [v0.1.3] - 2026-12-15

### Added
- **Shared `globalStopChecks` (language-agnostic common guardrails)**: Added top-level `globalStopChecks` support in `src/core.mjs` (automatically applied across every matched repository) and enabled safe, low-false-positive common defaults in `guardrails.config.example.json`:
  - Blocks staged `.env*` secret files while allowing `.env.example`, `.env.sample`, and `.env.template`.
  - Blocks staged private key / certificate files (`id_rsa`, `id_ed25519`, `*.pem`, `*.p12`, `*.key`).
  - Blocks newly added hardcoded secret / private key headers (`AKIA...`, `ghp_...`, `glpat-...`, `-----BEGIN ... PRIVATE KEY-----`).
  - Blocks unresolved Git merge conflict markers (`<<<<<<< `, `>>>>>>> `).
- **Comment-aware rule matching (`includeComments: true`)**: Added optional `includeComments` flag to `addedLineRules` and added `debugger` + `@ts-nocheck` checks to the frontend preset in `guardrails.config.example.json`.
- Expanded test suite to 9 tests verifying `globalStopChecks` and `includeComments`.

---

## [v0.1.2] - 2026-12-15

### Added
- **4-point Code Review verdict in preset guardrail cards**: Updated `presets/general.md`, `presets/typescript-frontend.md`, and `presets/php-legacy.md` so code reviews (PR / MR / diff) conclude with a concise 4-point verdict (`Pass / Issue / Unverified` + 1-line evidence):
  1. Within scope
  2. No speculative fallbacks / swallowed errors / redundant guards
  3. Reused matching existing logic
  4. Matched local file/module conventions
- Added `CHANGELOG.md` linked from both English and Chinese READMEs.

### Upgrade Notes
- New installs receive the updated preset cards automatically.
- Existing installs are never overwritten (`~/.config/agent-coding-guardrails/cards/`); pull the latest repo and optionally copy the final review-verdict bullet into your local cards.

---

## [v0.1.1] - 2026-12-07

### Fixed
- **Full Windows compatibility**:
  - Updated `src/core.mjs` to extract and match Windows drive paths (`C:\...`, `C:/...`), JSON-escaped backslashes (`C:\\...`), 8.3 short paths containing `~` (e.g. `ADMINI~1`), and `~\` home expansion; normalized paths to POSIX `/` before regex matching with case-insensitive Windows rule deduplication.
  - Updated `src/install.mjs` to use double-quoted commands on `win32` (compatible with `cmd /c` and paths containing spaces such as `C:\Program Files\nodejs\node.exe`), normalize backslashes during idempotent merge/uninstall, and support renamed repo folders.
- **Strict state directory isolation for custom configs**:
  - When `AGENT_GUARDRAILS_CONFIG` points to a custom `config.json`, session state now defaults to `<config-dir>/state` instead of sharing the global state directory.
  - Added `AGENT_GUARDRAILS_STATE_DIR` and `config.stateDir` (supports relative paths), plus config-relative resolution for `profile.cardPath`.

### Added
- **Auditable `rules_loaded:` receipt**: Added a single-line `rules_loaded:` receipt prompt to all preset cards and injection headers so code-edit replies clearly show which guardrail card and repository rules were actually loaded.
- Expanded automated test suite from 5 to 8 tests covering Windows paths, custom config state isolation, and `win32` installer behavior.

### Upgrade Notes (Windows users)
- Run `git pull` and re-run `node src/install.mjs --target <codex|antigravity|claude|all>` to regenerate Windows-safe double-quoted hook commands.

---

## [v0.1.0] - 2026-12-04

### Added
- Initial release of `agent-coding-guardrails` (zero npm dependencies, Node.js >= 18, MIT license).
- Shared config-driven core engine (`src/core.mjs`) and host adapters for **Codex**, **Antigravity**, and **Claude Code**.
- On-demand guardrail card injection with per-session deduplication, 1 MB chunked compaction detection + lightweight post-compaction read-rules index, and deterministic `Stop` diff/recent-`HEAD` checks with dual anti-loop guards and fail-open behavior.
- Safe, idempotent installer (`src/install.mjs`) with automatic config backup, `--uninstall`, and `--doctor`, plus preset cards (`general`, `typescript-frontend`, `php-legacy`) and `AGENTS.md` auto-install guide.
