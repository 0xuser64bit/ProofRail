# Proofrail — agent context

## Product

Proofrail is a local-first CI repair verification and test-integrity control plane. It records a
trusted test baseline, snapshots a candidate repair, deterministically detects weakened or altered
tests/configuration/CI/quality-gate inputs, executes the verification command in required sandbox
confinement, binds evidence to the exact inputs, and requires an explicit human decision before a
draft handoff bundle is generated.

**Current stage: local control-plane slice (v0.2.0).** Implemented in this repository:

- CLI (`serve`, `doctor`, `repo`, `baseline capture`, `verify`, `runs`, `review`, `promote`).
- Local HTTP API, SSE event stream, and accessible web dashboard (`src/ui/`).
- Trusted baseline manifests (`src/domain/manifest.ts`) and deterministic integrity rules
  (`src/domain/integrity.ts`, `src/domain/policy.ts`).
- Sandboxed independent verification (`src/verification/`): macOS `sandbox-exec` or Linux
  `bwrap`; fails closed when confinement is unavailable.
- Durable SQLite store with leases/fencing tokens, crash recovery, append-only evidence/decisions,
  and an idempotent outbox for draft bundle artifacts (`src/storage/`, `src/workflow/`).
- Playwright end-to-end browser tests with Axe accessibility scans (`tests/e2e/`).

**Not implemented:** Omega orchestration, Tirion/Claude worker execution, GitHub remote API/webhook
or PR automation, SonarQube/Vortex integration, model-provider configuration, and any paid service.
Draft bundles are local files only (`artifacts/<runId>/draft-pr.md`, `evidence.json`,
`candidate.patch`). Proofrail never opens, approves, or merges pull requests. Do not add external
integration placeholders or speculative configuration; propose the integration slice and ADR first.

## Non-negotiable invariants

1. Existing trusted regression tests must never be silently weakened, deleted or disabled.
2. SonarQube quality gates must never be bypassed or weakened to manufacture success.
3. Tirion changes must be independently verified; worker self-reports are not verification.
4. Workflows must be recoverable and external side effects idempotent (at-least-once recovery may
   repeat effects).
5. Untrusted repository code executes only in an appropriately isolated environment (fail closed).
6. Secrets must never be exposed to repository-executing workers or committed.
7. Pull requests remain subject to human approval; no automatic merging or self-approval.
8. Important engineering claims need reproducible evidence (commit, command, exit code, versions,
   artifacts).

Rationale: `docs/product/brief.md`; threats and controls: `docs/security/threat-model.md`.

## Architecture

Single private ESM TypeScript package on Node.js 26 Active LTS, pnpm 12, Vitest, Playwright.

- `src/main.ts` → `src/cli.ts`: composition root, argument parsing, `serve` lifecycle, output/exit
  codes. Only the CLI edge reads `process.env` and writes process streams.
- `src/runtime.ts`: opens the SQLite store, creates the run processor and HTTP server, starts
  pending promotions, and owns graceful shutdown.
- `src/domain/`: file classification/private-file exclusions, git plumbing, manifest capture and
  workspace snapshots, test/package parsing, deterministic policy and integrity analysis, repo
  command suggestions.
- `src/storage/`: `node:sqlite` schema/migrations and the typed store. State lives outside Git in
  `PROOFRAIL_STORE_DIR` (owner-only permissions, WAL). Events are persisted for SSE replay.
- `src/verification/`: sandbox detection/profiles/invocations (sanitized env, no network, no host
  home reads, writes confined to run dir), runner with timeout/abort/output caps/redaction.
- `src/workflow/`: durable run processor (lease heartbeat, fencing, cancellation, crash recovery
  with PID-liveness checks), promotion/outbox artifact builder.
- `src/server/`: native `node:http` API/static/SSE server, Zod validation, ETag/304, compression,
  security headers, same-origin checks, body caps, artifact digest verification.
- `src/ui/`: framework-free dashboard (`index.html`, `styles.css`, `theme.js`, `core.js`,
  `app.js`) served by the server; no inline scripts/styles (strict CSP) and no external assets.
- `src/config/env.ts` and `src/logging/logger.ts` remain leaves; configuration errors never echo
  values; Pino JSON logs with redaction.

Runtime config (all validated, never echoed): `PROOFRAIL_ENV`, `PROOFRAIL_LOG_LEVEL`,
`PROOFRAIL_STORE_DIR` (default `.proofrail`), `PROOFRAIL_HOST` (default `127.0.0.1`),
`PROOFRAIL_PORT` (default `4319`). CLI flags override host/port/store for `serve`.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm dev serve                 # run from TypeScript sources
pnpm build && pnpm start serve # run from dist/
pnpm typecheck                 # TS 7 tsc for src/tests + e2e tsconfig
pnpm lint                      # ESLint 10 + typescript-eslint strict typed rules
pnpm format / pnpm format:check
pnpm test                      # Vitest unit + integration (hermetic, no network)
pnpm test:e2e                  # Playwright browser tests (starts test harness server)
pnpm smoke:build               # verify built CLI/server/UI assets
pnpm check                     # format:check -> lint -> typecheck -> test -> build -> smoke:build
```

Run `pnpm check` and `pnpm test:e2e` before committing or claiming completion. Toolchain pins:
Node `>=26.15.0 <27`, pnpm 12.29 (`packageManager`), TS 7 `typescript-native` for `tsc` and TS 6
compatibility alias for typed ESLint; do not swap aliases casually.

## Engineering rules

- Strict ESM TypeScript; erasable syntax only; `.ts` relative specifiers (rewritten to `.js` in
  `dist/`). Avoid `any`, unsafe casts, non-null assertions, `console`, floating promises and hidden
  globals. Use `import type`; explicit return types on exported functions. See
  `.claude/rules/typescript.md`.
- Configuration is parsed at the boundary with Zod; fail closed; never echo supplied values.
  Logs are structured Pino events (`event` field); never log secrets. Redaction is defense in depth.
  See `.claude/rules/security.md`.
- Tests: Vitest unit tests beside modules (`src/**/*.test.ts`), process-level CLI/integration tests
  under `tests/**/*.test.ts`, Playwright specs under `tests/e2e/**/*.spec.ts`. Hermetic: no network,
  credentials or paid services. Never skip/weaken existing tests. See `.claude/rules/testing.md`.
- Architecture favors small explicit modules, dependency injection at edges; consequential choices
  get an ADR and doc/threat-model updates. See `.claude/rules/architecture.md`.
- Never commit `.env*` files (only non-secret `.env.example`), tokens, keys or credentials; never
  print them. `.proofrail/`, `test-results/`, `playwright-report/` are local artifacts.
- Git: small verifiable commits; Conventional Commits; imperative subject; explain why in body.
  **Do not add co-author trailers.** Stage explicitly; no `--no-verify`, no force-push, no auto-merge.
- UI changes: verify with `pnpm test:e2e`; keep CSP-compliant (no inline style/script attributes),
  accessible (labels, focus restore, semantics), and layout-stable (measure with Playwright).
- Verification isolation: never introduce an unsandboxed fallback; missing confinement must fail
  closed. Keep local secret/credential exclusions symmetric between baseline and candidate scans.

## Documentation map

- Product scope, invariants, implemented slice, cost/auth constraints: `docs/product/brief.md`
- Implemented modules, dependency rules, API/DB summary, future boundaries: `docs/architecture/overview.md`
- Decisions and index: `docs/architecture/decisions/README.md` (ADR-0008 covers this slice)
- Threat model and implemented vs required controls: `docs/security/threat-model.md`
- Developer and commit workflow: `docs/development/workflow.md`
- Task routing and AI context: `docs/ai/context-map.md`
- Tooling research: `docs/research/tooling.md`

When unsure, fail closed, choose the smallest safe change, verify with evidence, and document
unresolved questions instead of inventing APIs or guarantees.
