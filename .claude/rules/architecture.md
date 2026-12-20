---
paths:
  - 'src/**/*.ts'
  - 'docs/architecture/**/*.md'
  - 'docs/ai/**/*.md'
  - 'package.json'
  - 'tsconfig*.json'
---

# Architecture rules

## Current boundaries

- Keep Proofrail as a single private package. No workspaces, monorepo, web framework, ORM or plugin
  system without a concrete requirement and accepted ADR.
- `src/config/env.ts` and `src/logging/logger.ts` are leaf modules. `src/cli.ts` is the process
  composition root; it alone reads `process.env` and writes process streams. `src/runtime.ts`
  composes store, processor and server; `main.ts` only calls the CLI. New modules must declare which
  existing module owns them and must not create cycles.
- Dependency direction: `domain/*` does not import storage/server/workflow/UI; `storage/*` imports
  domain types; `verification/*` is independent; `workflow/*` composes domain + storage +
  verification; `server/*` composes storage, promotion and static assets; `ui/*` is browser-only.
- Runtime configuration variables are exactly `PROOFRAIL_ENV`, `PROOFRAIL_LOG_LEVEL`,
  `PROOFRAIL_STORE_DIR`, `PROOFRAIL_HOST`, `PROOFRAIL_PORT`. Add variables only for a real capability
  with schema validation, value-free errors, tests, `.env.example` and docs. No speculative external
  integration variables.
- Node executes `.ts` sources directly during development/tests; production build emits to `dist/`
  and copies UI assets (`scripts/copy-ui.mjs`). Use `.ts` relative specifiers and erasable syntax.
  `tsc` uses TypeScript 7 (`typescript-native`); ESLint's typed parser uses the TypeScript 6
  compatibility alias; keep `pnpm peers check` clean and revisit only with an ADR.
- `src/ui/` is framework-free browser JS with a strict CSP: no inline scripts/styles, no external
  assets/fonts, event delegation, escaped template rendering, and per-view load/render separation.
  Keep CSP-compliant and layout-stable; verify with Playwright + Axe.

## Product slice boundary

- The implemented slice is the local control plane: CLI, HTTP API/SSE, web dashboard, trusted
  baseline manifests, deterministic integrity rules, sandboxed verification runner, SQLite durable
  workflow with leases/fencing/recovery/idempotent promotion outbox, append-only evidence/approvals
  and local draft handoff bundles.
- External integrations (Omega orchestration, Tirion/Claude workers, GitHub remote API/PRs,
  SonarQube/Vortex) are still not implemented. Before adding one, write/update an ADR covering
  boundaries, trust model, persistence/recovery, auth/spend and evidence; update product brief,
  architecture overview, threat model, context map and tests.
- Respect the eight invariants: test integrity, quality-gate integrity, independent verification,
  recoverable/idempotent execution, untrusted-code isolation, secret isolation, human approval and
  reproducible evidence. When a design cannot enforce an invariant, fail closed and document it.
- Never introduce an unsandboxed execution fallback. Verification commands run only inside required
  confinement (`sandbox-exec` on macOS, `bwrap` on Linux); missing backend fails with
  `SANDBOX_UNAVAILABLE`.

## External integration guardrails (no code yet)

- **Omega:** durable state outside Git, atomic claims/leases/fencing, idempotent/outbox external
  effects, crash recovery tests; current local SQLite processor is not Omega. Resolve docs-vs-npm
  drift and pin versions when that slice starts.
- **Tirion:** untrusted worker zone; supported headless interface, least privilege, explicit strict
  sandbox/network limits, time/request/cost bounds, parsed `result-json`; worker output is claims
  only; independently verify produced changes.
- **SonarQube/Vortex:** protected gate inputs; independent fresh analysis of exact candidate commit;
  least-privilege control-plane token; fail closed missing/auth/error paths; no paid plan purchase
  under $0 without explicit authorization.
- **GitHub:** control-plane credentials only, never in workers; draft-only idempotent writes via
  outbox/dedupe; no auto-merge/self-approval; no privileged triggers on untrusted code.
- **Authentication/spend:** Claude Pro subscription auth only via supported Claude Code sign-in;
  never silently enable metered `ANTHROPIC_API_KEY` routes or paid resources.

## Decision and documentation hygiene

- ADRs are numbered, dated, concise and indexed in `docs/architecture/decisions/README.md`.
  Supersede/amend rather than rewriting accepted decisions.
- Keep `CLAUDE.md` under 200 lines and routing-focused; details belong in rules/docs/skills. Avoid
  duplicating instructions across layers.
- Update architecture docs/API/state machine descriptions when behavior, modules or storage change.
  Documentation claims must match implemented code; label deferred external designs clearly.
