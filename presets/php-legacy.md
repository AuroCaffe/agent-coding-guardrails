# Backend Coding Guardrails Card (Legacy PHP 7.2 / 7.4)

> High-density quick card. Always follow your repository's authoritative backend rules for domain and deployment details.

## 1. Runtime Compatibility (Hard Ban)
- Strictly match the production PHP runtime version of the target repo.
- On PHP 7.4 services: never use PHP 8.0+ syntax (`?->`, `match()`, `str_contains`, `str_starts_with`, `str_ends_with`, named args).
- On PHP 7.2 services: also avoid PHP 7.4+ syntax (`fn()` arrow functions, `??=`, typed class properties).
- Match local file style; do not bulk-add `declare(strict_types=1)` or rewrite unrelated signatures.

## 2. Minimal Diff, Fallbacks & Concurrency
- Implement only verified gaps while preserving backward compatibility for existing callers.
- Parse external payloads once at the boundary; never swallow exceptions into empty/success responses.
- Do not add new DB/Redis/distributed locks, explicit transactions, or retry loops without conflict evidence and review.

## 3. Git & Verification
- Verify the real remote branch and base commit before branching or rebasing; do not assume `main` or `master`.
- Inspect staged diff before committing; never commit `.env*` or machine-local agent integration files.
- Run `php -l` and targeted unit/integration tests for modified files; end code-edit replies with a single-line receipt: `rules_loaded: <guardrail card and repo rule/skill files actually read>` (or `none`).
- **Code review 4-point verdict (required for PR / MR / diff reviews)**: Always end with (1) Within scope, (2) No speculative fallbacks / swallowed errors / redundant guards, (3) Reused matching existing logic, (4) Matched local file/module conventions — each marked `Pass / Issue / Unverified` with 1-line evidence.
