# ADR-0004: Vitest for unit tests and process-level CLI integration tests

- **Status:** Accepted
- **Date:** 2026-12-17

> Note (2026-12-20): ADR-0008 adds Playwright + Axe browser E2E tests under `tests/e2e/` (`pnpm test:e2e`) alongside Vitest; coverage thresholds remain deferred.

## Context

- The foundation needs unit tests for configuration, logging and application composition, plus integration tests that exercise the real CLI process boundary (exit codes, stdout/stderr separation, structured logs and configuration failures).
- The codebase is ESM TypeScript executed natively by Node 26 in development. Tests should run TypeScript directly with minimal extra tooling and support watch mode for developers and coding agents.
- Node 26's built-in `node:test` runner is an alternative with zero test dependencies, but the team would need to assemble TypeScript execution, watch mode, mocking/spying, rich assertions and watch-friendly filtering manually. The repository values a mature, integrated developer loop with minimal bespoke test infrastructure.
- **Vitest 5.1.2** supports Node `^22.12 || ^24 || >=26`, handles ESM/TypeScript through Vite, supports watch mode, explicit imports (no global pollution), isolation and standard mocking. React/UI plugins are not needed for a Node CLI.
- Tests must be deterministic and must not depend on network access, real credentials, paid services or ambient developer environment variables.

## Decision

- Use **Vitest 5.1.2** as the single unit and integration test runner. Configure `vitest.config.ts` for the `node` environment with `include: ['src/**/*.test.ts', 'tests/**/*.test.ts']` and `restoreMocks: true`.
- Import `describe`, `expect`, `it` explicitly from `vitest`; do not enable globals. This keeps test files type-safe and explicit for agents and editors.
- Place focused unit tests next to their modules (`src/**/*.test.ts`) and process-level CLI integration tests under `tests/**/*.test.ts`. Integration tests spawn the real Node entry point (`node src/main.ts`) with a controlled environment and assert outputs/exit codes rather than importing private CLI internals.
- Keep test helpers local and small. Prefer behavior assertions over implementation details and avoid snapshots unless a reviewed, stable artifact requires them.
- Do not add coverage thresholds, browser mode, UI mode or heavy reporters in the foundation. Coverage tooling is deferred until product code creates meaningful coverage targets.

## Consequences

- **Positive:** one command runs all tests (`pnpm test`), fast watch loop (`pnpm test:watch`), native ESM/TypeScript support, explicit globals, and integration tests cover the process boundary that unit tests cannot.
- **Negative / trade-offs:** Vitest and its Vite dependency tree are development-only dependencies. Vite's transform differs from Node's native type stripping, but the CLI integration tests and `pnpm build`/`pnpm start` exercise the actual Node execution path, reducing divergence risk.
- **Discipline:** no network, credentials or paid services in tests. No test may be skipped or weakened to make CI pass (see invariant I1 and the review skill). When product features arrive, add integration seams (injected fakes, local fixtures) rather than hitting real external services.

## References

- [Vitest getting started](https://vitest.dev/guide/)
- [Vitest configuration](https://vitest.dev/config/)
- [Tooling research](../../research/tooling.md)
