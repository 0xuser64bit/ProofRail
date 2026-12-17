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
```

`pnpm dev` runs the foundation shell once, prints two structured JSON log records and
exits successfully.

## Commands

| Command           | Purpose                                         |
| ----------------- | ----------------------------------------------- |
| `pnpm dev`        | Run the shell from TypeScript sources with Node |
| `pnpm start`      | Run the built shell from `dist/`                |
| `pnpm build`      | Compile production JavaScript into `dist/`      |
| `pnpm typecheck`  | Type-check sources and tests with TypeScript    |
| `pnpm test`       | Run unit and integration tests once with Vitest |
| `pnpm test:watch` | Run tests in watch mode                         |

## Scope

This repository intentionally implements only the foundation. Omega workflows, GitHub
monitoring, test-integrity algorithms, Tirion execution, SonarQube API integration,
pull-request automation, dashboards and business logic are out of scope for this stage.
