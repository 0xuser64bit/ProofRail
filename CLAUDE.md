# Proofrail — Claude Code project context

## Product

Proofrail is an autonomous CI repair and test-integrity system. It will let autonomous coding agents investigate failed CI runs, repair application code, and prove that existing regression tests were not weakened to manufacture a passing build. Read `docs/product/brief.md` for the product context and invariant rationale.

**Current stage: engineering foundation only.** This repository contains a run-once TypeScript shell, configuration validation, structured logging, tests, tooling, CI and versioned project context. It does **not** implement Omega workflows, GitHub monitoring/webhooks, test-integrity algorithms, Tirion execution, SonarQube/Vortex integration, pull-request automation, dashboards or business logic. Do not add product features, placeholder adapters/directories or speculative environment variables unless the task explicitly implements that product slice; confirm scope first.

## Non-negotiable invariants

1. Existing trusted regression tests must never be silently weakened, deleted or disabled.
2. SonarQube quality gates must never be bypassed or weakened to manufacture success.
3. Tirion changes must be independently verified; worker self-reports are not verification.
4. Omega workflows must be recoverable, and external side effects must be idempotent (at-least-once recovery can repeat effects).
5. Untrusted repository code must execute only in an appropriately isolated environment.
6. Secrets must never be exposed to repository-executing workers or committed.
7. Pull requests remain subject to human approval; no automatic merging or self-approval.
8. Important engineering claims must have reproducible evidence (commit, command, exit code, versions, artifacts).

Rationale lives in `docs/product/brief.md`; threats and required future controls live in `docs/security/threat-model.md`. Flag any change touching these invariants for security review.

## Architecture (implemented)

Single private package on Node.js 26 Active LTS, pnpm 12, strict ESM TypeScript and Vitest.

- `src/main.ts` → `src/cli.ts`: process entry and composition root (arguments, exit codes, configuration/logger wiring, output).
- `src/app.ts`: `createApplication({ logger })` run-once shell; dependencies are injected.
- `src/config/env.ts`: Zod configuration schema at the boundary; throws `ConfigurationError` without echoing supplied values.
- `src/logging/logger.ts`: Pino JSON logger with base context, ISO timestamps, string levels and redaction.
- `src/app-info.ts`: application name/version constants (a test enforces agreement with `package.json`).

Dependency rules: configuration and logging are leaf modules; the application receives its logger by injection; only the CLI edge reads `process.env` or writes to process streams. Use `.ts` relative import specifiers so Node executes sources natively; `tsc` rewrites them to `.js` in `dist/`. No `tsx` dependency. Erasable syntax only: no enums, runtime namespaces, parameter properties or decorators. Details: `docs/architecture/overview.md` and ADRs in `docs/architecture/decisions/`.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm dev            # run the shell from src/main.ts
pnpm build && pnpm start
pnpm typecheck      # TypeScript 7 (typescript-native) tsc --noEmit
pnpm lint           # ESLint 10 + typescript-eslint (TS 6 compatibility API)
pnpm format         # Prettier write
pnpm format:check
pnpm test           # Vitest run
pnpm check          # format:check -> lint -> typecheck -> test -> build
```

Run `pnpm check` before committing or claiming completion. Toolchain pins: Node `>=26.15.0 <27` (`.nvmrc`), pnpm 12.29 via `packageManager` (not Corepack), explicit `rootDir`/`types` in tsconfig. The `typescript-native` alias provides `tsc` (TS 7.0.2); `typescript` is the TypeScript 6 compatibility package used by ESLint. Do not swap those aliases casually.

## Engineering rules

- TypeScript is strict ESM. Avoid `any`, unsafe casts, non-null assertions, `console`, floating promises and hidden globals. Use `import type`; give exported functions explicit return types. See `.claude/rules/typescript.md`.
- Configuration is parsed at the process boundary with Zod; declare only real variables; fail closed; never echo supplied values in errors. Logs are structured Pino events (`event` field); never log secrets. Redaction is defense in depth, not permission to log sensitive data. See `.claude/rules/security.md`.
- Tests use Vitest. Unit tests live beside modules under `src/**/*.test.ts`; process-level CLI tests live under `tests/**/*.test.ts` and spawn `node src/main.ts` with a controlled environment. No network, credentials or paid services in tests. Never skip or weaken tests to pass. See `.claude/rules/testing.md`.
- Architecture favors small explicit modules, dependency injection at edges, and no speculative abstractions, frameworks or monorepo. Record consequential decisions as ADRs and update docs with behavior. See `.claude/rules/architecture.md`.
- Never commit `.env*` files (only non-secret `.env.example`), tokens, keys or credentials; never print them. No paid API, hosting or subscription usage. Claude Pro must use supported subscription authentication via Claude Code, kept separate from metered Anthropic API billing. Vortex needs a separate paid SonarQube Cloud subscription and is not configured. See ADR-0006.
- Git: small independently verifiable commits; Conventional Commits (`type(scope): summary`) with an imperative subject; explain why in the body. **Do not add co-author trailers.** Stage explicitly; no `--no-verify`, no force-push, no auto-merge. Preserve existing user changes and inspect the full diff before committing. See `docs/development/workflow.md`.

## AI-native review workflow

- Path rules in `.claude/rules/` load when matching files are touched; read the relevant rule before editing.
- Use `/proofrail-review` (`.claude/skills/proofrail-review/SKILL.md`) for reviews. It covers test-integrity preservation, security and secrets, untrusted repository execution, Omega persistence and idempotency, SonarQube quality-gate integrity, human approval boundaries, and verifiable execution evidence.
- Specialist read-only reviewers: `architecture-reviewer` and `security-reviewer` in `.claude/agents/` have tools limited to Read, Grep, Glob. They are Claude Code development assistants, **not** Proofrail runtime Omega agents. Do not give them shell or write tools.
- `.claude/settings.json` denies `.env*` reads/edits, blocks reads/writes outside working directories, disables bypass-permissions mode, asks before `git push`/`gh pr merge`, and runs a deterministic Prettier hook after Edit/Write. Do not reintroduce blanket permission bypasses or credentials in Claude configuration. No MCP server is configured; intended integration points are documented in `docs/ai/context-map.md` and are added only with their integration slice.

## Documentation map

- Product scope, invariants and cost/auth constraints: `docs/product/brief.md`
- Implemented modules, dependency rules and intended product boundaries: `docs/architecture/overview.md`
- Decision records and index: `docs/architecture/decisions/README.md`
- Research findings and unresolved compatibility questions: `docs/research/tooling.md`
- Threat model and security controls: `docs/security/threat-model.md`
- Developer and commit workflow: `docs/development/workflow.md`
- Task-to-context routing, reviewer distinction and MCP integration points: `docs/ai/context-map.md`

When unsure, fail closed, choose the smallest safe change, verify with evidence, and document unresolved questions instead of inventing APIs.
