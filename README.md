# Proofrail

Proofrail is an autonomous CI repair and test-integrity system. This repository is
currently at the **engineering foundation** stage: it contains a minimal runnable
TypeScript shell, configuration validation, structured logging, tests and development
tooling. No product workflows are implemented yet.

## Requirements

- Node.js 26.15 or newer in the 26.x Active LTS line (see `.nvmrc`)
- pnpm 12.29 (pinned in `package.json`; Corepack is not required)
- Git

## Quick start

From a fresh clone of this repository:

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm check
```

`pnpm dev` runs the foundation shell once, prints two structured JSON log records and
exits successfully. `pnpm check` runs the complete local verification sequence.

## Commands

| Command             | Purpose                                             |
| ------------------- | --------------------------------------------------- |
| `pnpm dev`          | Run the shell from TypeScript sources with Node     |
| `pnpm start`        | Run the built shell from `dist/`                    |
| `pnpm build`        | Compile production JavaScript into `dist/`          |
| `pnpm typecheck`    | Type-check sources and tests with TypeScript        |
| `pnpm lint`         | Lint TypeScript and JavaScript with ESLint          |
| `pnpm format`       | Format supported files with Prettier                |
| `pnpm format:check` | Verify formatting without changing files            |
| `pnpm test`         | Run unit and integration tests once with Vitest     |
| `pnpm test:watch`   | Run tests in watch mode                             |
| `pnpm check`        | Run format check, lint, type-check, tests and build |

## Configuration

| Variable              | Accepted values                                              | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |

Invalid configuration prints the offending variable names to stderr and exits with code
1 without echoing supplied values. `.env.example` lists the supported variables; scripts
do not load `.env` automatically. Export variables or run with `node --env-file=.env
src/main.ts`.

## Scope

This repository intentionally implements only the foundation. Omega workflows, GitHub
monitoring, test-integrity algorithms, Tirion execution, SonarQube API integration,
pull-request automation, dashboards and business logic are out of scope for this stage.
