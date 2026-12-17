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

- Keep the foundation as a single private package. Do not introduce workspaces, a monorepo, a web framework, a database, a plugin system or generic abstractions without a concrete product requirement and an accepted ADR.
- `src/config/env.ts` and `src/logging/logger.ts` are leaf modules. `src/app.ts` receives its logger through dependency injection and does not read `process.env` or write process streams. `src/cli.ts` is the composition root; `src/main.ts` only invokes the CLI. New modules must declare which existing module owns them and must not create cycles.
- The only runtime configuration variables are `PROOFRAIL_ENV` and `PROOFRAIL_LOG_LEVEL`. Add variables only when a real capability needs them, with schema validation, safe error handling, tests, `.env.example` and documentation. Do not invent integration env vars in advance.
- Node executes `.ts` sources directly during development/tests; the production build emits to `dist/`. Use `.ts` relative import specifiers and erasable syntax. The TypeScript compiler is TypeScript 7 (`typescript-native`), while ESLint's type-aware parser uses the TypeScript 6 compatibility alias; keep `pnpm peers check` clean and revisit only with an ADR.
- No product modules or placeholder directories exist yet. Do not create `src/omega`, `src/tirion`, `src/sonar`, empty adapter interfaces, fake workflow states or configuration keys "for later".

## Foundation-to-product boundary

- Foundation changes may improve the shell, validation, logging, test/tooling, CI and context documentation. They must not implement Omega workflows, GitHub monitoring/webhooks, test-integrity algorithms, Tirion execution, SonarQube/Vortex integration, PR automation, dashboards or business logic.
- Before adding a product capability, write/update an ADR covering boundaries, trust model, persistence/recovery, authentication/spend and evidence. Update `docs/product/brief.md`, `docs/architecture/overview.md`, `docs/security/threat-model.md`, this rule if needed, and `docs/ai/context-map.md`.
- Respect the eight invariants: test integrity, quality-gate integrity, independent verification, recoverable/idempotent execution, untrusted-code isolation, secret isolation, human approval and reproducible evidence. When a design cannot enforce an invariant, fail closed and document the limitation instead of claiming protection.

## Future integration guardrails (no code yet)

- **Omega:** durable state must outlive the process (not in-memory for production), recovery is at-least-once, leases/fencing guard claims, and external side effects use idempotency keys, deduplication or an outbox. Runtime state stays outside Git; do not invent Omega APIs; pin package versions and resolve the docs-vs-npm drift.
- **Tirion:** the worker is untrusted-execution territory. Use the supported headless interface, least-privilege access, explicit sandbox requirements, network limits, time/request/cost bounds and parsed `result-json` outcomes. Never infer success from exit code alone; independently verify changes.
- **SonarQube / Vortex:** quality gates are protected inputs and must be evaluated independently of the worker. Vortex requires a paid subscription; do not assume entitlement or configure MCP before the integration slice.
- **GitHub and other external writes:** control-plane credentials never enter the worker; writes are draft-only and idempotent; no auto-merge or self-approval; no privileged workflow triggers on untrusted code.
- **Authentication and spend:** Claude Pro subscription auth goes through supported Claude Code sign-in, not Omega's API-key routes. Never enable metered API usage, paid infrastructure or SonarQube plans silently; the foundation budget is $0.

## Decision and documentation hygiene

- ADRs are numbered, dated, kept concise and indexed in `docs/architecture/decisions/README.md`. Supersede rather than rewrite accepted decisions.
- Keep `CLAUDE.md` under 200 lines and make it a routing/constraint document; put detailed procedures in skills or docs and path-specific details in `.claude/rules/`. Do not duplicate the same instructions across layers.
- Update architecture diagrams/descriptions when module responsibilities, dependency direction or runtime behavior change. Documentation claims must match implemented code; label future designs clearly as not implemented.
- Keep `docs/ai/context-map.md` accurate: task routing, the distinction between Claude Code development subagents and future Omega agents, and deferred MCP integration points.
