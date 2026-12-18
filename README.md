# Agent Coding Guardrails

**One set of project rules for your team's AI coding assistants.**

Local hooks load a short rule card for the repository and task at hand. After context compaction, they restore the active cards and list recently read rule files. Before the agent finishes, they check the Git diff and point it to violations.

**Built-in adapters** for Codex, Claude Code and Antigravity share the same rules. Other tools with compatible hooks can reuse those rules through a custom adapter.

English · [简体中文](README.zh-CN.md) · [Try the demo](#try-the-demo) · [Quick start](#quick-start) · [AI Agent Auto-Install Guide (`AGENTS.md`)](AGENTS.md) · [Changelog](CHANGELOG.md)

![Simulated Codex session showing a restored rule card, an as any violation at src/user.ts:3 and the corrected diff](docs/images/guardrails-en.gif)

## Try the demo

With Git and Node.js 18+, run the [example](examples/demo.mjs) in a local checkout. No npm dependencies, agent account or global hooks required.

```bash
git clone https://github.com/AuroCaffe/agent-coding-guardrails.git
cd agent-coding-guardrails
node examples/demo.mjs
```

The demo simulates Codex events and runs the actual checks in a temporary Git repository. Watch the rule return after compaction, then see `BLOCK` at `src/user.ts:3` turn into `PASS` when the script removes the cast.

Next, the script stages a dummy `.env` containing only `DEMO=true` alongside the code. The hook flags it. **The demo script** unstages just `.env` and verifies that the file is still on disk and the code is still staged. In your project, you or the assistant act on the warning. The demo cleans up its temporary directory and leaves your settings untouched.

![Simulated Codex events showing a staged .env warning and the demo unstaging only that file before rechecking](docs/images/guardrails-env-en.gif)

---

## Why This Exists

Relying solely on `AGENTS.md` / `CLAUDE.md` breaks down in real multi-repo workflows in three predictable ways:

1. **Forgotten rules at turn 1** — Loading every repo rule globally burns tokens and dilutes attention, while relying on agents to remember to read them often fails.
2. **Rule amnesia after context compaction** — System prompts survive compaction, but detailed rule files loaded via tool calls get folded away. Forcing a full re-read on every compaction creates a *re-read → fill context → compact again* loop.
3. **Soft reminders still miss deterministic mistakes** — Even with clear instructions, models occasionally stage `.env` / private keys, hardcode secrets, leave unresolved Git conflict markers, slip `as any` / `@ts-nocheck` / `debugger` into diffs, edit generated files, or write syntax incompatible with production runtimes.

## How It Works

```mermaid
flowchart TD
    A["Single Source of Truth<br/>~24-line Guardrail Cards + config.json"] --> B["Pre-Turn Inject Hook<br/>Codex / Claude: UserPromptSubmit<br/>Antigravity: PreInvocation"]
    B --> C{"Coding context matched<br/>or compaction occurred?"}
    C -- "No / Already injected" --> D["Silent no-op (0 extra tokens)"]
    C -- "First match" --> E["Inject profile guardrail card once"]
    C -- "After compaction" --> F["Re-inject guardrail card +<br/>Read-Rules Index (read on-demand)"]
    E --> G["Agent edits & tests code"]
    F --> G
    G --> H["Stop Hook<br/>Scan unstaged/staged diff or recent HEAD commit"]
    H --> I{"Deterministic violation?<br/>(and new diff hash)"}
    I -- "No" --> J["Finish response normally"]
    I -- "Yes" --> K["Block once with file:line findings"]
    K --> G
```

### Key Features

- **Zero npm dependencies & cross-platform**: Pure Node.js (`>= 18`) built-ins only, supporting **macOS, Linux, and Windows** (including Windows `cmd /c` double-quoted paths, drive letters, JSON-escaped backslashes, and 8.3 short paths with `~`). Fail-open by design — never breaks your chat session.
- **Shared rules, different repositories**: Use one `config.json` to flag staged `.env` files across matched repositories, restrict `as any` in a TypeScript app and flag syntax incompatible with older PHP versions in another project.
- **Auditable `rules_loaded:` receipt**: Prompts the agent to end code-edit replies with a one-line `rules_loaded:` receipt listing the actual guardrail card and repository rule/skill files read, making rule adherence immediately visible.
- **Structured 4-point code review verdict**: Preset cards prompt code reviews (PR / MR / diff) to conclude with a concise 4-point check (`Pass / Issue / Unverified` + 1-line evidence): scope discipline, no speculative fallbacks/swallowed errors, reuse of matching existing logic, and adherence to local conventions — without adding noise to regular code edits.
- **Compaction-aware re-injection**: Streams transcripts in 1 MB chunks to detect compaction (`compacted` / `CHECKPOINT` / `compact_boundary`) and re-injects previously active profiles even if your next message is just `"continue"`.
- **Lightweight read-rules index (anti-re-read loop)**: On compaction, extracts recently read rule paths from the last 512 KB of tool calls (deduplicated via `realpath`, capped at 8) and reminds the agent to re-read **only** what's needed before non-trivial edits.
- **Deterministic `Stop` guardrails**:
  - Scans added lines (`+`) only, skipping comments and (optionally) test files & string literals.
  - Catches fresh commits too: if the worktree is clean right after a `git commit` within 15 minutes, it inspects `git show HEAD`.
  - Built-in dual anti-loop guards: respects host continuation flags and hashes diffs (SHA-256) so an identical diff is blocked **at most once**.
- **Safe, idempotent installer**: Automatically resolves the absolute `node` binary path, backs up existing configs, merges hooks without clobbering yours, and supports clean `--uninstall` and `--doctor`.

---

## Built-in adapters

| Host | Inject Hook | Compaction Detection | Stop Hook | Config Target |
| --- | --- | --- | --- | --- |
| **Codex** | `UserPromptSubmit` | `"type": "compacted"` | `Stop` (`decision: "block"`) | `~/.codex/hooks.json` |
| **Antigravity** | `PreInvocation` | `"type": "CHECKPOINT"` | `Stop` (`decision: "continue"`) | `~/.gemini/config/plugins/agent-coding-guardrails/` |
| **Claude Code** | `UserPromptSubmit` | `compact_boundary` / `compacted` | `Stop` (`decision: "block"`) | `~/.claude/settings.json` |

**Adding another tool.** Keep your [rules](guardrails.config.example.json) and [cards](presets/). Map the tool's prompt and stop events (or equivalent callbacks) to the [shared checks](src/core.mjs) and translate the results back into the format the tool expects. Rule recovery also needs a way to recognize compaction and read the tool's session history. See the [existing adapters](src/adapters/).

---

## Quick Start

### Option 1: Install via CLI

From the [checkout above](#try-the-demo), choose a host. Running the demo is optional.

```bash
# Pick one host: codex | antigravity | claude | all
node src/install.mjs --target all

# Verify setup & run test suite
node src/install.mjs --doctor
npm test
```

**Check your repository after installation.** Diff checks, including staged `.env` checks, only run when a profile matches your repository. Run this command in the guardrails checkout, replacing the example path with your project directory or a subdirectory.

```bash
node src/install.mjs --doctor --repo "/path/to/shop-ui"
```

- `Stop profiles: frontend` means the repository matches the frontend profile. Check the hook registration for your assistant separately in the same output.
- `NO MATCH` exits with status 1 and prints a JSON example for this Git root. The check leaves your config untouched.
- `OUT OF SCOPE` exits with status 1 when `workspaceScopePattern` excludes this Git root. Check the workspace scope before changing profiles.

If no profile matches, set the intended profile’s `repoPathPattern` in the file shown under `Config file` (default `~/.config/agent-coding-guardrails/config.json`) and rerun the check. Use the suggested exact path or `"(?:^|/)shop-ui$"` for repositories named `shop-ui`. Preserve any patterns needed for other repositories. You can also [match by file](#matching-repositories-by-file) to share a profile across differently named checkouts.

### Option 2: Let Your AI Agent Install & Customize It

Paste this prompt to Codex, Antigravity, or Claude Code:

> Read `AGENTS.md` in `https://github.com/AuroCaffe/agent-coding-guardrails`, install it for my local host(s), customize `~/.config/agent-coding-guardrails/config.json` for my repositories, and verify with `npm test` and `--doctor`.

---

## Configuration

The installer creates a starter config at `~/.config/agent-coding-guardrails/config.json` and copies preset cards to `~/.config/agent-coding-guardrails/cards/` (existing files are never overwritten).

Override the config path anytime via `AGENT_GUARDRAILS_CONFIG=/path/to/config.json` (session state automatically isolates to `<config-dir>/state`, or override via `config.stateDir` / `AGENT_GUARDRAILS_STATE_DIR`).

Key configuration fields in `config.json` (see [`guardrails.config.example.json`](guardrails.config.example.json)):

- `globalStopChecks`: Shared repo-agnostic `Stop` checks applied to every matched repo automatically — starter config blocks staged `.env*` secrets (allowing `.env.example` / `.env.sample` / `.env.template`), private key files (`id_rsa`, `id_ed25519`, `*.pem`, `*.key`), obvious hardcoded keys, and unresolved Git merge conflict markers (`<<<<<<< ` / `>>>>>>> `).
- `profiles[]`:
  - `cardPath`: Path to your concise (~20–30 line) Markdown guardrail card (supports `~/`, `~\`, or paths relative to `config.json`).
  - `repoPathPattern`: Regex matching target repository / worktree paths.
  - `promptPattern`: Regex matching coding prompts for that stack.
  - `rulePathPatterns`: Regexes identifying detailed rule files to include in the post-compaction read-rules index.
  - `requiredFiles`: Optional list of repo-relative files/symlinks to verify exist (warns if broken).
  - `stopChecks`:
    - `forbiddenFilePatterns`: Files that should never be modified (e.g., generated locale bundles).
    - `forbiddenStagedPatterns`: Files that must never be staged/committed.
    - `addedLineRules`: Regex rules checked on newly added lines (`filePattern`, `skipTests`, `includeComments`, `stripStrings`, `repoFilterPattern`, `pattern`, `message` — frontend preset includes `as any`, `as unknown as`, `debugger`, and `@ts-nocheck`).
    - `runPhpLint`: Optional `php -l` syntax check for touched `.php` files when `php` CLI is available.

### Matching repositories by file

Add `"detectFiles": ["tsconfig.json"]` to the existing frontend profile in `config.json`. The injection and Stop hooks now select it whenever the Git root contains that file, even when you work in a subdirectory. A prompt match alone can inject a card but does not enable diff checks.

- A profile matches if its `repoPathPattern` matches **or** any file in `detectFiles` exists. Use literal paths relative to the Git root. Absolute paths, `..` segments and directories are ignored. All matching profiles apply.
- To cover other Git repos, add `{ "id": "general", "fallback": true, "cardPath": "cards/general.md" }` to `profiles`. A new request uses fallback cards only when no regular profile matches. After compaction, the hook also restores previously active cards, including fallback cards, once each.
- Stop chooses profiles per repository and applies `globalStopChecks` to both kinds of match. Reading a file in another repository alone does not trigger a Stop check there. Both hooks can discover repositories from edits and commits. Use `workspaceScopePattern` to restrict discovery to matching Git roots.

### Splitting profiles into files

The default user config loads `~/.config/agent-coding-guardrails/profiles.d/*.json` automatically. For example, save the general profile above as `90-general.json` in that directory.

**Using a custom config?** To keep loading files beside it, set `"profilesDir": "profiles.d"` in the main config. Only choose a directory you trust. You can also supply an absolute path. Relative directory and card paths resolve from the main config directory.

Keep a `profiles` array in the main file, even if empty. Each extra file can contain one profile or an object with a `profiles` array. Inline profiles take precedence, followed by non-hidden JSON files in filename order. The loader skips duplicate IDs, unreadable entries and extra profiles with invalid regexes. Run `node src/install.mjs --doctor` to see the affected files and fields.

### Adding Your Own Rules

- **Deterministic `Stop` checks**: Add cross-repo rules to top-level `globalStopChecks`, or stack/repo-specific rules to `profiles[].stopChecks` (e.g., blocking generated files like `*.pb.go`, `FOR UPDATE`, `eslint-disable`, or debug leftovers; set `"includeComments": true` when matching comment directives). Keep only near-zero false-positive patterns in `Stop` hooks.
- **Semantic / style guardrails**: Edit your concise cards in `~/.config/agent-coding-guardrails/cards/*.md` (keep them ~20–30 lines with hard bans + pointers to full docs).
- **New language / repo profiles (Python, Go, Java, etc.)**: Append a new entry to `profiles[]` in `~/.config/agent-coding-guardrails/config.json`, then run `node src/install.mjs --doctor` to verify paths.

---

## Upgrade

```bash
cd agent-coding-guardrails
git pull
node src/install.mjs --target all
npm test
```

> Existing `~/.config/agent-coding-guardrails/config.json` and `cards/*.md` are preserved during upgrades. See [`CHANGELOG.md`](CHANGELOG.md) for what changed and any optional preset card additions.

## Uninstall

Removes only hooks registered by `agent-coding-guardrails` while preserving your other hooks and custom config/cards:

```bash
node src/install.mjs --target all --uninstall
```

## License

[MIT](LICENSE)
