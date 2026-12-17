# Proofrail

Proofrail is an autonomous CI repair and test-integrity system. It will let autonomous coding agents investigate failed CI runs, repair application code, and prove that existing regression tests were not weakened to manufacture a passing build.

**Status: engineering foundation complete; product workflows are not implemented.** This repository currently contains a minimal run-once TypeScript shell, validated configuration, structured logging, tests, development tooling, CI verification, engineering documentation and versioned Claude Code project context. See [Foundation scope boundary](#foundation-scope-boundary) for the exact line between what exists and what comes next.

## Requirements

- **Node.js 26.15 or newer in the 26.x Active LTS line** (`.nvmrc` pins `26.15.0`; engine range `>=26.15.0 <27` is strictly enforced).
- **pnpm 12.29.0** (pinned in `package.json`; Corepack is not required). Install with `npm install -g pnpm@12.29.0`, the standalone pnpm installer, or `pnpm self-update` from pnpm 11.10+.
- **Git** with configured author identity.

No credentials, paid services or `.env` file are required to install, run or verify the foundation.

## Quick start

From a fresh clone of this repository:

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm check
```

- `pnpm dev` runs the foundation shell once from TypeScript sources, prints two single-line JSON log records (`application.started`, `application.stopped`) and exits 0.
- `pnpm check` runs formatting check, lint, type-check, all tests and the production build. It must pass before committing or claiming completion.
- `pnpm build && pnpm start` runs the compiled shell from `dist/` with source maps.

The [development workflow](docs/development/workflow.md) covers prerequisites, commit conventions, architecture decisions, AI-assisted development, cost/auth rules and troubleshooting in detail.

## Commands

| Command             | Purpose                                                               |
| ------------------- | --------------------------------------------------------------------- |
| `pnpm dev`          | Run the shell from `src/main.ts` with Node native type stripping.     |
| `pnpm start`        | Run the built shell from `dist/`.                                     |
| `pnpm build`        | Clean `dist/` and compile production JavaScript with TypeScript.      |
| `pnpm typecheck`    | Type-check sources and tests with TypeScript 7 (`tsc --noEmit`).      |
| `pnpm lint`         | Lint TypeScript and JavaScript with ESLint 10 + typescript-eslint.    |
| `pnpm format`       | Format supported files with Prettier.                                 |
| `pnpm format:check` | Verify formatting without changing files.                             |
| `pnpm test`         | Run unit and CLI integration tests once with Vitest.                  |
| `pnpm test:watch`   | Run tests in watch mode.                                              |
| `pnpm check`        | Run format check, lint, type-check, tests and build in sequence.      |
| `pnpm peers check`  | Verify the dependency peer graph stays clean (especially TS aliases). |

## What the foundation shell does

| Invocation                 | Behavior                                                                                                  | Exit |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | ---- |
| `proofrail`                | Validates environment configuration, logs `application.started` and `application.stopped`, exits.         | 0    |
| `proofrail --help`/`-h`    | Prints usage without needing valid configuration.                                                         | 0    |
| `proofrail --version`/`-v` | Prints `proofrail 0.1.0` without needing valid configuration.                                             | 0    |
| Invalid configuration      | Prints offending variable names and expected shapes to stderr, never the supplied values; starts nothing. | 1    |
| Unexpected arguments       | Prints error and usage to stderr; starts nothing.                                                         | 2    |

The shell intentionally has no HTTP server, database, queue, workflow engine, external API client or product logic.

## Configuration

| Variable              | Accepted values                                              | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |

Configuration is parsed with Zod at the process boundary; unknown environment variables are ignored and defaults are explicit. `.env.example` is non-secret. Scripts do **not** auto-load `.env`: export variables, or run `node --env-file=.env src/main.ts`. No other configuration variables exist yet; do not add speculative integration variables.

Logs are Pino JSON on stdout with base fields `service`, `version`, `environment`, ISO timestamps, string levels and sensitive-field redaction as defense in depth. Configuration errors go to stderr and never echo values. Never log or commit secrets; redaction is not permission to log sensitive data.

## Repository map

```text
.
├── CLAUDE.md                         Concise root context for Claude Code (<200 lines)
├── .claude/
│   ├── settings.json                 Conservative permissions + deterministic edit hook
│   ├── rules/                        Path-scoped TypeScript, security, testing, architecture rules
│   ├── skills/proofrail-review/      Repeatable seven-area review procedure
│   ├── agents/                       Read-only architecture-reviewer and security-reviewer
│   └── hooks/format-edited-file.mjs  Prettier formatter for Edit/Write (path-contained, no shell)
├── .github/
│   ├── workflows/ci.yml              Read-only, SHA-pinned verification on Ubuntu
│   └── dependabot.yml                Weekly grouped update PRs (human review only)
├── src/
│   ├── main.ts, cli.ts               Entry point / composition root
│   ├── app.ts, app-info.ts           Run-once application shell and metadata
│   ├── config/env.ts                 Zod schema and ConfigurationError
│   └── logging/logger.ts             Pino JSON logger
├── tests/                            CLI integration, Claude config and CI contract tests
├── docs/
│   ├── product/brief.md              Scope, invariants, cost/auth, foundation boundary
│   ├── architecture/                 Overview + ADR index and records
│   ├── research/tooling.md           Official-source findings and unresolved questions
│   ├── security/threat-model.md      Assets, boundaries, threats, controls required next
│   ├── development/workflow.md       Developer and commit workflow, troubleshooting
│   └── ai/context-map.md             Task routing, reviewer distinction, deferred MCP points
├── eslint.config.mjs                 Type-aware flat ESLint configuration
├── tsconfig.json, tsconfig.build.json Strict TypeScript configuration and production emit
├── vitest.config.ts                  Node test configuration
├── .env.example, .editorconfig, .nvmrc, .npmrc, .prettierrc.json, .prettierignore
└── package.json, pnpm-lock.yaml      Scripts, exact pins and locked package manager graph
```

## Foundation scope boundary

**Included in this foundation:**

- Minimal executable TypeScript application shell with explicit exit codes, fail-fast environment validation, structured JSON logging and redaction, and a small injectable module boundary (`config` and `logging` as leaves, `app` receiving its logger, `cli` as composition root).
- Strict toolchain: Node.js 26.15 Active LTS with native type stripping in development, TypeScript 7.0.2 native `tsc` for type-check/build, TypeScript 6 compatibility package for type-aware ESLint, Prettier 3.10, Vitest 5.1, exact dependency pins and a frozen lockfile.
- Unit tests, process-level CLI integration tests, and repository contract tests for Claude settings/reviewers/hook and GitHub workflow security properties.
- Versioned AI-native context: concise `CLAUDE.md`, four path-scoped rules, the `proofrail-review` skill, two read-only specialist subagents, conservative settings/permissions, a deterministic Prettier hook, an ADR trail and an AI context map. No MCP servers or credentials are configured.
- GitHub Actions CI running the same verification commands with read-only permissions, SHA-pinned actions and Dependabot PRs for review.
- Documentation of product scope, eight architectural invariants, architecture boundaries, ADRs, tooling research, threat model and developer workflow.

**Explicitly not implemented (and not to be invented as placeholders):**

- Omega agent workflows, durable run stores or model-provider configuration.
- GitHub monitoring, webhook processing, repository API clients, branch/PR automation or any remote writes.
- Test-integrity baseline capture or detection algorithms.
- Tirion repair execution, headless worker adapters or Claude plan routing.
- SonarQube/Vortex API/MCP integration, quality-gate automation, credentials or projects.
- Product dashboards, HTTP services, databases, queues, business logic, placeholder interfaces/directories, or speculative integration environment variables.

Product work begins only after this foundation is reviewed and accepted, with dedicated slices and ADRs resolving open integration, trust-boundary, persistence, evidence and authentication/spend questions. See [ADR-0006](docs/architecture/decisions/0006-defer-product-integrations-and-subscription-auth.md).

## Architectural invariants

These principles apply to every future design and change; rationale is in [the product brief](docs/product/brief.md) and threats/controls in [the threat model](docs/security/threat-model.md).

1. Existing trusted regression tests must not be silently weakened, deleted or disabled.
2. SonarQube quality gates must never be bypassed or weakened to manufacture success.
3. Tirion changes must be independently verified.
4. Omega workflows must be recoverable, and external side effects must be idempotent.
5. Untrusted repository code must execute in an appropriately isolated environment.
6. Secrets must never be exposed to repository-executing workers or committed.
7. Pull requests remain subject to human approval; no automatic merging or self-approval.
8. Important engineering claims must have reproducible evidence.

## AI-native Claude Code capabilities

- **Project context:** [`CLAUDE.md`](CLAUDE.md) (76 lines) explains product, foundation scope, invariants, architecture, commands, rules and documentation map without relying on conversation history.
- **Path-specific rules:** [`.claude/rules/`](.claude/rules) covers TypeScript/JavaScript, security/secrets, testing, and architecture/future integration guardrails. Each uses `paths:` frontmatter so it loads only when relevant files are touched.
- **Review skill:** [`.claude/skills/proofrail-review/SKILL.md`](.claude/skills/proofrail-review/SKILL.md) defines a read-only, evidence-based review across test-integrity preservation, security and secrets, untrusted repository execution, Omega persistence/idempotency, SonarQube quality-gate integrity, human approval boundaries, and verifiable execution evidence. It requires cited findings, a per-area verdict and honest `N/A`/not-verified states.
- **Read-only specialist reviewers:** [`.claude/agents/architecture-reviewer.md`](.claude/agents/architecture-reviewer.md) and [`.claude/agents/security-reviewer.md`](.claude/agents/security-reviewer.md) are limited to `Read, Grep, Glob` — no Bash, write tools, MCP, hooks or subagent spawning. They are Claude Code development assistants, **not** Proofrail runtime Omega agents.
- **Conservative settings and hook:** [`.claude/settings.json`](.claude/settings.json) keeps `defaultMode: "default"`, disables bypass-permissions mode, blocks file-tool reads/writes outside working directories, denies `.env*` read/edit paths, asks before `git push` and `gh pr merge`, allows no blanket allow rules, contains no credentials or MCP config, and registers a deterministic Prettier hook for `Edit|Write`. The hook runs without a shell, validates JSON input, confines formatting to resolved real paths inside the project/cwd and reports failures; it is tested for in-project formatting and outside-file non-interference.
- **Routing map:** [`docs/ai/context-map.md`](docs/ai/context-map.md) routes tasks to context, explains the subagent/Omega-agent distinction and lists deferred MCP integration points (GitHub, local SonarQube/Vortex, Omega, Tirion) without configuring any.

Limitations: the Claude Code CLI was not installed in this environment, so `claude doctor`, `/context` and live skill/subagent execution were not run. Repository contract tests cover settings, reviewer tool restrictions, skill coverage and hook behavior. A maintainer should run `claude doctor`, `/context` and `/proofrail-review` in a real Claude Code session before relying on the configuration operationally.

## CI and security checks

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs one `Verify` job on hosted `ubuntu-24.04` for pushes to `main` and pull requests: SHA-pinned `actions/checkout` (v7.0.1, `persist-credentials: false`) and `pnpm/setup` (v3.2.0, Node from `.nvmrc`, frozen lockfile required, store cache saved only on `main` pushes), then `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`.
- Top-level token permissions are `contents: read`; there are no secrets, write permissions, deployments, self-hosted runners, `pull_request_target` or privileged `workflow_run` triggers. No auto-merge/auto-approval exists.
- [`.github/dependabot.yml`](.github/dependabot.yml) proposes weekly grouped PRs for `github-actions` and `npm` (max five open each), for human review and merge.
- `tests/repository-ci.test.ts` guards these structural properties; ADR-0007 records the decision. `pnpm install --frozen-lockfile` and YAML parsing were verified locally.
- **Limitation:** this workspace has no GitHub remote, so the workflow was not executed on GitHub. After pushing, a human must confirm the first run and enable branch protection/required checks, secret scanning/push protection and repository Actions policy.

## Documentation index

| Document                                               | Purpose                                                                                                                                                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Product brief](docs/product/brief.md)                 | Product context, eventual capabilities, responsibilities, eight invariants, cost/auth constraints, foundation scope.                                                   |
| [Architecture overview](docs/architecture/overview.md) | Implemented module map and dependency rules; intended product boundaries clearly marked not implemented.                                                               |
| [ADR index](docs/architecture/decisions/README.md)     | Accepted decisions 0001–0007: runtime/pnpm, TypeScript split, config/logging, Vitest, AI context, deferred integrations, CI security.                                  |
| [Tooling research](docs/research/tooling.md)           | Checked-date findings and source URLs for Node, pnpm, TypeScript, Claude Code, Omega, Tirion, SonarQube/Vortex and GitHub Actions; unresolved compatibility questions. |
| [Threat model](docs/security/threat-model.md)          | Assets, actors, trust boundaries, threats T1–T10 mapped to invariants, foundation controls actually present, controls required before product capabilities ship.       |
| [Development workflow](docs/development/workflow.md)   | Setup, commands, TDD loop, Conventional Commits (no co-author trailers), AI-assisted development, dependency/CI policy, cost rules, ADR process, troubleshooting.      |
| [AI context map](docs/ai/context-map.md)               | Context loading, task routing, Claude Code subagents vs. future Omega agents, deferred MCP integration points and auth reminders.                                      |
| [`CLAUDE.md`](CLAUDE.md)                               | Root context loaded by Claude Code every session.                                                                                                                      |

## Cost and authentication boundaries

- **Additional spend: $0.** No API credits, subscriptions, hosting, paid runners or SonarQube Cloud plans were purchased or configured.
- **Claude Pro is not an API key.** Future coding-worker execution should use the supported Claude Code subscription route (for example Tirion's `claude-plan` profile through locally signed-in Claude Code ≥2.1.346). Omega's own `anthropic:`/`claude:` model routes use `ANTHROPIC_API_KEY` and bill API usage; they must never be enabled silently. Plan overage/“billed past your plan” behavior must be observed and fail closed before any worker slice ships.
- **Vortex is separately paid.** SonarQube Cloud Vortex requires an Enterprise or annual Team subscription, CI analysis context on a long-lived branch and local file access (local CLI/plugin/stdio MCP only). No entitlement exists here and no SonarQube project or token was created.
- **No MCP configured.** Intended integration points are documented only; actual connections arrive with their dedicated implementation slice, ADR, credential handling and tests.

## Known limitations at foundation completion

- Product functionality (Omega workflows, test-integrity verification, Tirion execution, SonarQube/Vortex integration, PR automation, dashboard) is not implemented by design.
- The GitHub Actions workflow has not run on GitHub yet (no remote in this environment); equivalent commands pass locally. Claude Code CLI, Tirion, Omega and SonarQube/Vortex tooling were not installed or exercised here; configuration and research reflect official documentation checked 2026-12-16/17 and remain subject to runtime validation in their slices.
- TypeScript 7.0.2 (`tsc`) and the TypeScript 6 compatibility alias (for typescript-eslint 8.76) are a documented transitional split until TypeScript 7.1's compiler API and typescript-eslint support arrive; both compilers run in `pnpm check`.
- Omega documentation showed v1.0.1 while npm listed newer package versions; the Omega/Tirion orchestration boundary, Vortex entitlement and exact evidence/sandbox designs are unresolved and tracked in [tooling research](docs/research/tooling.md) and ADR-0006. Do not assume APIs, billing or isolation guarantees until verified in those slices.

## License

Private and proprietary (`UNLICENSED`). All rights reserved.
