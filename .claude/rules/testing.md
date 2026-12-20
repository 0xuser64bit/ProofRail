---
paths:
  - 'src/**/*.test.ts'
  - 'tests/**/*.ts'
  - 'vitest.config.ts'
  - 'playwright.config.ts'
---

# Testing rules

- Use Vitest with explicit imports from `vitest` (`describe`, `expect`, `it`); globals are disabled.
  Unit tests run in the `node` environment via `pnpm test` (`pnpm test:watch` for watch mode).
- Put focused unit tests beside the module (`src/**/*.test.ts`). Put process-level CLI/integration
  tests under `tests/**/*.test.ts`; CLI tests spawn the real `node src/main.ts` with a controlled
  environment and assert exit codes, stdout/stderr separation and JSON logs. Repository contract
  tests under `tests/*.test.ts` guard Claude config, hooks and CI properties.
- Browser end-to-end tests live under `tests/e2e/**/*.spec.ts` and run with `pnpm test:e2e`
  (Playwright). The E2E harness starts the real runtime/store/integrity engine/SSE/UI with a
  deterministic verification-command double so coverage works on hosts without sandbox backends;
  the real sandboxed runner is covered by Vitest. Include Axe accessibility scans, layout/focus
  checks, live SSE, offline/reconnect, error recovery, mobile overflow and critical approval/
  promotion flows. Do not weaken assertions to make UI tests pass.
- Test behavior and contracts, not private implementation details. Use clear behavior-oriented test
  names. Avoid snapshots unless a stable artifact genuinely needs one; keep small and reviewed.
- Tests are deterministic and hermetic: no network, credentials, paid services, real clock sleeps
  for synchronization (use polling/waits), ambient developer environment variables or reliance on a
  local `.env`. Construct explicit `env` objects and pass minimal environments to child processes.
  Clean up temporary directories/repos in `finally` or `afterEach`/`afterAll`; no leaked child
  processes/servers/timers.
- Cover failure and security-relevant paths, not just happy paths: invalid configuration without
  echoing values, log redaction, CLI stdout/stderr separation, unknown args exit 2, read-only
  reviewer tools, hook path containment, corrupt baseline fail-closed, integrity rules for deleted/
  skipped/focused/weakened tests and protected inputs, lease/fencing/recovery, cancellation,
  approval note requirements, idempotent promotion/artifact digest checks, sandbox denied network/
  home reads/outside writes and fail-closed behavior without confinement, HTTP validation/security
  headers/ETag/SSE replay/artifact integrity, browser error/offline/mobile/a11y states.
- Never skip, disable, delete, weaken or loosen existing tests to make a change pass, and never use
  `.only`. No retry/quarantine workarounds to hide nondeterminism. Update a trusted test only when
  behavior changes intentionally, with review and explanation in the commit.
- When a test needs an external system, inject a fake at the boundary or add a local fixture; do
  not call real services. Live/subscription smoke checks are documented manual steps, not required
  for `pnpm check`/CI. Sandbox-dependent integration tests must assert either real confinement
  behavior (when backend exists) or the fail-closed contract (when absent), never silently skip.
- `pnpm check` runs format check, lint, typecheck (app + e2e tsconfigs), all Vitest tests, build and
  build smoke; run `pnpm test:e2e` for browser coverage. A change is not verified until relevant
  commands have run after the final edit.
