# Architecture overview

This document describes two things separately:

1. **What exists today** in the engineering foundation.
2. **Intended product boundaries** that are documented for future work but are **not implemented**.

The foundation is intentionally small. Product capabilities described in future tense should not be mistaken for code, interfaces or infrastructure in this repository.

## 1. Implemented foundation

The repository is a single private package (`proofrail`) on Node.js 26 Active LTS with pnpm 12. It is an ESM TypeScript application. There is no HTTP server, database, queue, agent runtime, external API client or product workflow yet.

### Module map

```text
src/
  main.ts          Process entry point: calls runCli() and sets the exit code.
  cli.ts           Argument parsing, configuration loading, logger construction,
                   application composition and top-level error handling.
  app.ts           createApplication({ logger }) — the run-once application shell.
  app-info.ts      Application name and version constants (verified against package.json).
  config/
    env.ts         loadConfig(env) and ConfigurationError (Zod schema at the boundary).
  logging/
    logger.ts      createLogger(settings, destination?) — structured Pino JSON logger.
```

### Dependency direction

```text
main.ts
  └── cli.ts
        ├── app-info.ts
        ├── config/env.ts        (leaf; no knowledge of logging or CLI)
        ├── logging/logger.ts    (leaf; receives primitive logger settings)
        ├── app.ts               (depends only on an injected Pino Logger type)
        └── composes the application and owns process concerns
```

Rules:

- `config/env.ts` and `logging/logger.ts` are leaf modules. They do not import the CLI or application.
- `app.ts` receives its logger through dependency injection. It does not read `process.env`, write to stdout, or construct its own logger.
- `cli.ts` is the composition root: it loads and validates configuration, creates the logger, creates the application and maps outcomes to process exit codes. Process-level writes and exit codes stay at this edge.
- `main.ts` stays a two-line entry point so the CLI can be tested as a process without hidden top-level behavior.
- Modules use explicit `.ts` relative import specifiers so Node can execute TypeScript sources directly; the production build rewrites them to `.js` in `dist/`.

### Runtime behavior of the shell

- `proofrail` (no arguments) validates environment configuration, creates a structured logger, runs the application shell once, logs `application.started` and `application.stopped`, and exits `0`.
- `--help`/`-h` prints usage and exits `0`; `--version`/`-v` prints `proofrail 0.1.0` and exits `0`. Both work without valid runtime configuration so help and version remain accessible in broken environments.
- Unknown arguments print usage to stderr and exit `2`.
- Invalid configuration prints the offending variable names and schema messages to stderr and exits `1` without starting the application or echoing supplied values.
- An unexpected failure inside `application.run()` is logged as `application.failed` with error details and exits `1`.

### Configuration

| Variable              | Accepted values                                              | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |

Configuration parsing is strict at the application boundary: invalid values fail closed, defaults are explicit in code, and unrelated environment variables are ignored. There are no secrets in the foundation's configuration and no `.env` auto-loader dependency. Future secret-bearing configuration must be added only with an explicit schema, redaction rules, tests and a threat-model update; error output must never echo raw values.

### Logging

The shell emits single-line JSON to stdout using Pino. Base bindings are `service`, `version`, `environment`; timestamps are ISO-8601; levels are string labels; event names live in the `event` field. Sensitive field names (`password`, `secret`, `token`, `apiKey`, `authorization` at top level and one nested level, plus request authorization/cookie headers) are redacted as defense in depth.

Redaction is a last line of defense, not permission to log secrets. Product code must never put credentials, raw test environments, authorization headers or private key material into log fields or messages.

### Testing and quality gates

- Vitest runs unit tests colocated under `src/**/*.test.ts` and process-level CLI tests under `tests/**/*.test.ts`.
- CLI integration tests spawn `node src/main.ts` with a controlled environment, asserting exit codes, stdout/stderr separation, JSON log structure, redaction and fail-safe config errors.
- `pnpm check` runs Prettier check, ESLint with type-aware strict rules, `tsc --noEmit`, Vitest, and the production `tsc` build.
- Production build output lives in `dist/` and is gitignored. `pnpm start` runs the built shell with source maps.

### Repository-level safeguards in the foundation

- `.gitignore` excludes build output, dependencies, local `.env` files (except the non-secret `.env.example`), personal Claude Code settings and local memory.
- Claude Code project configuration is versioned under `.claude/` with conservative permissions, read-only specialist reviewers, path-scoped rules, a review skill and a deterministic formatting hook. No MCP server is configured.
- GitHub Actions runs the same verification commands as `pnpm check` using a read-only `GITHUB_TOKEN` and SHA-pinned actions. Dependabot proposes dependency and action updates as pull requests for human review.
- Security invariants and the threat model constrain future work; repository contract tests guard structure and settings that can be checked cheaply.

## 2. Intended product boundaries (not implemented)

The following is a conceptual map of the future system. It intentionally avoids TypeScript interfaces, folders, packages or configuration variables until those capabilities are designed and implemented in dedicated slices.

```text
Failed CI run (GitHub)
        │
        ▼
Proofrail control plane + Omega orchestration
  - trusted baseline capture
  - durable workflow state / checkpoints
  - idempotent external side-effect coordination
        │
        ▼
Isolated worker environment (Tirion headless)
  - untrusted repository code
  - no host credentials or production secrets
  - constrained network and filesystem
        │
        ▼
Independent verification (outside the worker)
  - preserved trusted tests / deterministic integrity checks
  - build and test execution
  - SonarQube quality gate / Vortex analysis where available
        │
        ▼
Evidence assembly + draft pull request (GitHub)
        │
        ▼
Human review and merge decision
```

Responsibilities and trust assumptions for each future boundary:

| Future boundary                   | Responsibility                                                                                                                                                                       | Trust posture and constraints                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Control plane / orchestration** | Owns workflow state, schedules work, assembles evidence and coordinates external writes. Likely built around Omega durable runs with persistent stores and explicit recovery policy. | Trusted Proofrail code, but least privilege for external credentials. Must survive crashes without duplicating side effects. Never lets a worker's self-report count as independent verification.     |
| **Coding worker (Tirion)**        | Investigates failure and proposes/executes a code repair inside an isolated copy of the target repository via a supported headless interface.                                        | Runs untrusted repository code. Treat as compromised-by-default: no long-lived secrets, constrained network, resource/time/cost limits, auditable exit classification and transcript.                 |
| **Verification**                  | Independently checks the trusted baseline, test integrity, build/tests, and SonarQube/Vortex quality and security findings.                                                          | Must run outside the worker's control, using protected baseline and gate definitions. Verification inputs are not silently mutable by the repair agent. Fail closed on missing baseline or gate data. |
| **Evidence / GitHub boundary**    | Captures reproducible records (commits, commands, tool versions, exit codes, gate results) and writes draft pull requests or comments with idempotency.                              | Credentials stay in the control plane, never in the worker. External writes are idempotent and draft-only; no auto-merge or auto-approval.                                                            |
| **Human reviewer**                | Reviews the draft PR, evidence and deviations, then decides whether to merge.                                                                                                        | Final authority. Proofrail can reduce review effort but cannot replace approval.                                                                                                                      |

Exact module boundaries, storage engines, schemas, APIs and package splits are intentionally **not** defined yet. The repository remains a single package until a concrete product requirement and an accepted ADR justify more structure.

## 3. Architectural principles for future work

1. **Explicit boundaries, small pieces.** Add a module when a product capability exists, with a clear owner and dependency direction. Prefer function arguments for dependencies and composition at the edge over speculative interfaces, generic frameworks or premature monorepos.
2. **Fail closed on trust decisions.** Missing baselines, unavailable quality gates, ambiguous authentication modes, sandbox escape or unverifiable evidence must block promotion, not downgrade silently to "probably fine".
3. **Keep verification independent.** The worker cannot be the final judge of whether verification was preserved. Integrity checks, test execution and quality gates must be orchestrated outside the worker's trust domain.
4. **At-least-once execution needs idempotent effects.** Durable workflows will retry. External side effects need idempotency keys, deduplication or transactional outbox patterns; durable checkpoints alone do not prevent duplicate PRs/comments/pushes.
5. **Secrets never enter the untrusted zone.** The worker receives only scoped, ephemeral capabilities (or none). Control-plane credentials remain outside the sandbox and out of logs/artifacts.
6. **Draft-only, human-approved output.** Any GitHub write path is designed for draft PRs and human approval. Automation must not approve or merge its own work.
7. **Evidence over summaries.** Gates consume structured, reproducible evidence (commit IDs, commands, exit codes, tool versions, hashes/artifact references), not free-form agent confidence.
8. **Record consequential decisions.** New external dependencies, trust boundaries, persistence choices, provider/auth routes or delivery mechanisms get an ADR in `docs/architecture/decisions/` and a threat-model update.
9. **Spend no money silently.** No paid API, hosting or subscription is enabled by default. Subscription-backed execution must be verified and clearly separated from metered API billing.
10. **Stay within scope.** Foundation work does not add placeholder product code. Product slices begin only after the foundation is accepted and state which invariant and threat-model concerns they address.
