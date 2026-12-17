---
paths:
  - 'src/**/*.test.ts'
  - 'tests/**/*.ts'
  - 'vitest.config.ts'
---

# Testing rules

- Use Vitest with explicit imports from `vitest` (`describe`, `expect`, `it`); globals are disabled. Tests run in the `node` environment via `pnpm test` (or `pnpm test:watch` during development).
- Put focused unit tests beside the module (`src/**/*.test.ts`). Put process-level tests under `tests/**/*.test.ts`; CLI tests spawn the real entry point `node src/main.ts` with a controlled environment and assert exit code, stdout/stderr and JSON log records.
- Test behavior and contracts, not private implementation details. Use clear behavior-oriented test names. Avoid snapshots unless a stable artifact genuinely needs one; if used, keep it small and reviewed. No UI/browser/coverage tooling in the foundation.
- Tests are deterministic and hermetic: no network, credentials, paid services, real clock sleeps, ambient developer environment variables, or reliance on a local `.env`. Construct explicit `env` objects for configuration calls and pass minimal environments to child processes. Clean up temporary directories in `finally` blocks.
- Cover the failure and security-relevant paths, not just happy paths: invalid configuration fails closed without echoing supplied values, log redaction works, CLI stdout/stderr separation is correct, unknown arguments exit 2, read-only reviewer tools cannot write, and the formatting hook only touches files inside the project. Add tests for every new configuration variable, hook, workflow or security boundary.
- Never skip, disable, delete, weaken or loosen existing tests to make a change pass, and do not use `.only`. Never add retry/quarantine workarounds to hide nondeterminism. If a trusted test encodes old behavior, update it only when the behavior change is intentional, reviewed and explained in the commit.
- When a test needs an external system, inject a fake at a boundary or add a local fixture; do not call the real service. For future product slices, live/subscription smoke checks must be documented manual steps, not required for `pnpm check` or CI.
- Repository contract tests may read committed files (for example `CLAUDE.md`, `.claude/settings.json`, `.github/workflows/ci.yml`) to guard security properties. Keep those assertions structural and non-brittle, and update them when the documented contract changes.
- `pnpm check` runs format check, lint, type-check, all tests and the production build. A change is not verified until the relevant commands have been run after the final edit.
