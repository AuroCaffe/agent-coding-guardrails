# Frontend Coding Guardrails Card (TypeScript / Vue / React)

> High-density quick card. For repository-specific details, consult your project's `AGENTS.md` and `.agents/rules/` (or `docs/rules/`).

## 1. Reuse & Repo Hygiene
- Check sibling modules and shared components/hooks before writing new UI or state utilities; reuse directly when semantics match.
- Verify you are on the intended branch/worktree and follow repository branch & commit conventions.

## 2. Minimal Diff & Anti-Overengineering
- Edit only files directly tied to the task; avoid drive-by formatting, CSS tweaks, or refactoring unrelated code.
- Keep single-use logic inline; do not extract trivial helpers, `computed`, or adapter layers just to shorten lines.
- Add concise comments only for non-obvious business intent, protocol invariants, or race conditions.

## 3. Type Safety & Hard Bans
- Never introduce `as any` or unjustified double assertions (`as unknown as T`).
- Do not fabricate API fields, enums, permission keys, or silent fallback defaults that mask real failures.
- Normalize/validate external API, URL, storage, or socket payloads once at the entry boundary.
- Never hand-edit generated locale bundles (e.g., `locales/**/all.json`); follow the repository's i18n workflow.

## 4. Verification
- Run targeted `typecheck`, `eslint`, and unit tests for the touched scope; state clearly if any check was skipped.
- Summarize modified files and verification evidence before committing or delivering; end code-edit replies with a single-line receipt: `rules_loaded: <guardrail card and repo rule/skill files actually read>` (or `none`).
- **Code review 4-point verdict (required for PR / MR / diff reviews)**: Always end with (1) Within scope, (2) No speculative fallbacks / swallowed errors / redundant guards, (3) Reused matching existing logic, (4) Matched local file/module conventions — each marked `Pass / Issue / Unverified` with 1-line evidence.
