# Coding Guardrails Card (General)

> High-density checklist. For detailed conventions, follow your repository's `AGENTS.md` / `CLAUDE.md` / project rule files.

## 1. Facts & Reuse First
- Verify existing files, types, and call chains before editing; never invent field names, routes, or error semantics.
- Reuse existing helpers/components when contracts match; avoid redundant thin wrappers or parallel implementations.

## 2. Minimal, Surgical Changes
- Touch only files directly required by the task; do not reformat or refactor unrelated healthy code.
- Keep single-use logic inline; do not add speculative abstractions, feature flags, retries, or silent fallbacks.
- Remove any unused imports or variables introduced by your own edit; leave pre-existing code untouched unless asked.

## 3. Boundaries & Error Handling
- Validate external inputs once at the entry boundary (API, storage, CLI args); avoid repetitive defensive checks deeper inside.
- Follow existing error-handling patterns; never swallow unknown errors into empty values (`''`, `0`, `false`, `[]`, `{}`).

## 4. Verification & Delivery
- Close the loop with targeted tests, typecheck, or lint; distinguish static checks from runtime verification.
- Never stage or commit local secrets, `.env*`, or machine-local agent config files.
- Report what changed, how it was verified, and any uncovered paths; end code-edit replies with a single-line receipt: `rules_loaded: <guardrail card and repo rule/skill files actually read>` (or `none`).
- **Code review 4-point verdict (required for PR / MR / diff reviews)**: Always end with (1) Within scope, (2) No speculative fallbacks / swallowed errors / redundant guards, (3) Reused matching existing logic, (4) Matched local file/module conventions — each marked `Pass / Issue / Unverified` with 1-line evidence.
