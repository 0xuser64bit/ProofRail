# Development workflow

This guide covers the engineering workflow for the Proofrail foundation. Product workflows do not exist yet; keep changes inside the foundation boundary described in `docs/product/brief.md` unless a task explicitly starts a product slice.

## 1. Prerequisites and setup

- **Node.js 26.15 or newer in the 26.x Active LTS line** (`.nvmrc` pins `26.15.0`; `package.json` enforces `>=26.15.0 <27` with `engine-strict=true`).
- **pnpm 12.29.0** (pinned via `packageManager`; Corepack is not required and is absent from Node 26). Install with `npm install -g pnpm@12.29.0`, the standalone pnpm installer, or let an existing pnpm 11.10+ self-update. `pnpm --version` should report `12.29.0`.
- **Git** with configured author identity. No global credentials or paid services are required.

From a fresh clone of the repository:

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm check
```

`pnpm dev` runs the foundation shell once from TypeScript sources and prints two JSON log records. `pnpm check` runs formatting, lint, type-check, tests and build — run it before committing or claiming completion.

## 2. Commands

| Command             | Purpose                                                                |
| ------------------- | ---------------------------------------------------------------------- |
| `pnpm dev`          | Run the shell from `src/main.ts` with Node native type stripping.      |
| `pnpm start`        | Run the built shell from `dist/` with source maps.                     |
| `pnpm build`        | Clean `dist/` and compile production JavaScript with `tsc`.            |
| `pnpm typecheck`    | Run TypeScript 7 (`typescript-native`) with `--noEmit`.                |
| `pnpm lint`         | Run ESLint 10 with type-aware typescript-eslint rules and no warnings. |
| `pnpm format`       | Format supported files with Prettier.                                  |
| `pnpm format:check` | Verify formatting without changing files.                              |
| `pnpm test`         | Run all Vitest unit and CLI integration tests once.                    |
| `pnpm test:watch`   | Run Vitest in watch mode during development.                           |
| `pnpm check`        | Run format check → lint → type-check → tests → build.                  |

Targeted checks while iterating: `pnpm exec vitest run tests/cli.integration.test.ts`, `pnpm exec vitest run src/config/env.test.ts`, `pnpm exec tsc --noEmit`, `pnpm exec eslint path/to/file.ts`. Always finish with `pnpm check`.

## 3. Runtime configuration and secrets

Supported variables (no others yet):

| Variable              | Accepted values                                              | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |

- Scripts do **not** auto-load `.env`. Export variables in the shell or run `node --env-file=.env src/main.ts` after copying `.env.example` to `.env`.
- Invalid configuration prints the offending variable names and schema messages to stderr, exits 1 and does not echo values. Keep that property when adding variables.
- Never commit `.env*` (only non-secret `.env.example`), tokens, keys, cookies, personal Claude settings or secret-bearing fixtures. Never print secrets in logs, errors, tests, CI output, commit messages or docs.
- Pino redaction is defense in depth; do not log raw environments, headers, request bodies or provider responses. New secret-bearing configuration requires a dedicated design, value-free validation, redaction review and threat-model update.
- Use owner-only credential stores outside the repository for any future user credential. Project configuration (`.claude/settings.json`, MCP config, workflow files) never contains credentials.

## 4. Development loop

1. **Clarify scope.** Confirm whether the task is foundation work or an explicitly requested product slice. Foundation work must not add product features, placeholder adapters/directories or speculative env vars. Read `CLAUDE.md`, the relevant `.claude/rules/` file and docs before editing.
2. **Design when consequential.** For new dependencies, trust boundaries, persistence, external writes, auth/spend routes or structural changes, write or update an ADR first (see section 9). Keep the design as small as the requirement allows.
3. **Slice the work.** Split into small, independently verifiable commits. Each commit should leave the repository usable and checks passing.
4. **Test first / cover failure paths.** Prefer a failing test that captures the behavior, then the minimal implementation. Cover invalid input, fail-closed behavior, redaction, path containment and security-relevant edges — not only the happy path. Never skip, weaken or delete trusted tests to make a change pass.
5. **Implement within module boundaries.** Configuration and logging are leaves; the application receives its logger by injection; only the CLI edge touches `process.env` and process streams. Use `.ts` relative specifiers and erasable TypeScript syntax. Add a module only when a real capability needs it.
6. **Verify and inspect.** Run targeted tests while iterating, then `pnpm check`. Inspect `git status`, `git diff` and the full staged diff; fix anything you introduced. Check docs/ADRs/rules/context map/tests stay consistent with behavior.
7. **Record evidence.** Before committing or reporting, capture the commit SHA, commands run, exit codes and any limitation honestly. Never claim a check passed if it was skipped or failed.

## 5. Git and commit conventions

- Use **Conventional Commits**: `type(scope): summary`. Common types: `feat`, `fix`, `docs`, `chore`, `ci`, `refactor`, `test`, `build`, `perf`. Scope is optional and lowercase (for example `chore(config): ...`).
- Subject is imperative, concise (roughly ≤ 72 characters), no trailing period. Use the body to explain **why**, context and notable trade-offs; wrap body lines around 72 characters. Example: `chore: establish development and quality tooling`.
- In the foundation, product `feat` commits should not appear until a product slice is explicitly started; use `chore`, `docs`, `ci`, `test` as appropriate.
- **Do not add AI co-author trailers** (`Co-authored-by: ...`). Do not claim authorship for tools.
- One logical slice per commit; stage explicit paths instead of blind `git add -A`; never mix unrelated changes.
- **Never** use `--no-verify`, skip hooks, force-push, hard-reset shared work, rewrite shared history, or push without explicit human authorization. Do not amend commits that others may have based work on. Preserve existing user changes; inspect before overwriting.
- Committing directly to `main` is acceptable for local foundation setup in this competition workspace; once a remote and collaborators exist, use short-lived branches/pull requests. Automation must never merge or approve pull requests; humans review and merge.
- Before committing, `git diff --cached --check` should be clean and `git status` should show only intended files. After committing, confirm the working tree is clean and record the SHA.

## 6. Working with an automated agent

When a coding agent contributes:

- Point it at `CLAUDE.md` and `docs/ai/context-map.md`. It must read the relevant `.claude/rules/` and docs instead of relying on chat history.
- Keep permission prompts enabled. Do not run Claude Code with blanket bypasses or add them to project settings. The formatting hook, `.env*` denies, outside-working-directory blocks, push/merge prompts and read-only specialist reviewers exist to reduce accidental harm; they are not a substitute for reviewing the diff.
- The `.claude/agents/architecture-reviewer.md` and `security-reviewer.md` subagents are **Claude Code development reviewers, not Proofrail runtime Omega agents**. They inspect files with `Read, Grep, Glob` only; supply them the diff/context they cannot gather via shell and verify their findings yourself.
- Use `/proofrail-review` (`.claude/skills/proofrail-review/SKILL.md`) for substantive reviews. Treat findings as evidence-based signals: fix blockers/high issues, verify claims, and never let a review skill or model self-report substitute for executed checks.
- If you change `CLAUDE.md`, rules, skills, subagents, settings or hooks, update `tests/claude-config.test.ts`, keep `CLAUDE.md` under 200 lines, preserve conservative permissions and read-only reviewer tools, and update ADR-0005/context map when boundaries change. Do not add MCP servers or credentials without a dedicated integration ADR.

## 7. Dependencies, CI and supply chain

- Prefer no new dependency when a small, tested use of Node or an existing package suffices. Choose packages based on actual requirements, official documentation and verified current versions — not popularity or outdated tutorials.
- Pin exact versions in `package.json`, commit `pnpm-lock.yaml`, and use `pnpm install --frozen-lockfile` in CI and fresh setups. **Never** run `pnpm up` casually inside a feature commit. `pnpm peers check` should stay clean.
- Treat install scripts, new runtime dependencies, action updates and non-registry sources as supply-chain decisions: review them, record consequential ones in an ADR, and prefer no install script.
- `.github/workflows/ci.yml` runs format check, lint, type-check, tests and build on `ubuntu-24.04` for pushes to `main` and pull requests. Top-level permissions are `contents: read`; actions are pinned to full commit SHAs with version comments; `actions/checkout` uses `persist-credentials: false`; `pnpm/setup` reads `.nvmrc`/`packageManager`, requires the lockfile and saves cache only on `main` pushes. Do not add secrets, write permissions, `pull_request_target`, privileged `workflow_run` checkouts, self-hosted runners or auto-merge.
- Action updates come from Dependabot or reviewed PRs: verify the new full SHA belongs to the upstream repository, keep the version comment accurate and let `tests/repository-ci.test.ts` pass. When the repository gets a remote, a human must enable branch protection/required checks, secret scanning/push protection and Actions policy, and confirm the first real CI run.
- The CI workflow has not been executed on GitHub yet because this workspace has no remote; local `pnpm check` and `pnpm install --frozen-lockfile` validate the same commands. Record that limitation when reporting results.

## 8. Cost, authentication and data rules

- **$0 additional spend:** do not purchase API access, subscriptions, hosting, runners, SonarQube plans or paid third-party services. No paid service is configured in the foundation.
- **Claude Pro vs metered API:** Claude Pro subscription usage must go through supported Claude Code subscription authentication (for example Tirion's `claude-plan` profile backed by locally signed-in Claude Code). Omega's own `anthropic:`/`claude:` model routes read `ANTHROPIC_API_KEY` and bill API usage. Never add `ANTHROPIC_API_KEY` or silently switch to metered API billing. Future subscription-backed execution must detect plan overage and fail closed rather than incur surprise charges.
- **Vortex:** requires a separate paid SonarQube Cloud Enterprise or annual Team subscription and CI analysis context. Do not create a SonarQube project, token, MCP configuration or purchase in the foundation; verify any existing entitlement before an integration slice.
- **Data handling:** do not send repository content, logs or prompts to unconfigured external services. Tests and CI make no network calls. Future integrations must document what leaves the machine, retention/redaction and provider terms.

## 9. Documentation and ADR process

- Record consequential decisions in `docs/architecture/decisions/NNNN-kebab-title.md` using the structure in the ADR README; add the entry to its index. Accepted ADR history is not rewritten — supersede with a new ADR.
- Keep `docs/architecture/overview.md` aligned with implemented modules and dependency direction; label future boundaries clearly as not implemented. Update `docs/product/brief.md` for scope/invariants changes, `docs/security/threat-model.md` for new threats or controls, and `docs/ai/context-map.md` for context routing changes.
- `CLAUDE.md` is a concise routing/constraint document under 200 lines. Put detailed procedures in skills or docs and file-specific constraints in `.claude/rules/`; do not duplicate the same rules across layers.
- `docs/research/tooling.md` records official-source findings and unresolved compatibility questions. Update it when versions, auth behavior or tool contracts change.
- Documentation claims must match reality. Do not describe planned controls as implemented; state limitations and missing verification.

## 10. Troubleshooting

| Symptom                                       | Fix                                                                                                                                                                                                                                           |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Unsupported engine` / install refuses to run | Check `node --version`; install Node 26.15.x (Active LTS) and retry. `.nvmrc` pins `26.15.0`.                                                                                                                                                 |
| `tsc` reports unexpected version              | `pnpm exec tsc --version` should be 7.0.2 via `typescript-native`; the `typescript` package alias is TypeScript 6 for ESLint. Re-run `pnpm install --frozen-lockfile`.                                                                        |
| `pnpm peers check` reports an issue           | Do not force-install. The TS 7 alias must remain `typescript-native`, not `@typescript/native`, until typescript-eslint supports TS 7.1.                                                                                                      |
| Formatting hook fails after an edit           | Run `pnpm install` so `node_modules/prettier/bin/prettier.cjs` exists; check the reported file/Prettier error, then run `pnpm format`.                                                                                                        |
| Invalid configuration error                   | Read the variable names in stderr; values are intentionally not echoed. Verify against `.env.example` or the table above. Remember `.env` is not loaded automatically.                                                                        |
| `pnpm dev` shows old environment values       | Scripts do not load `.env`; update exported variables or use `node --env-file=.env src/main.ts`.                                                                                                                                              |
| Frozen lockfile fails in CI/fresh clone       | Run `pnpm install` locally to update `pnpm-lock.yaml` intentionally, commit it, and rerun `pnpm install --frozen-lockfile`. Never bypass with `--no-frozen-lockfile` in CI.                                                                   |
| Claude Code commands/settings not recognized  | The CLI was not installed in the foundation environment; run `claude doctor`, `/context` and `/proofrail-review` in a real Claude Code session with a recent version and report/fix issues via a reviewed change with updated contract tests. |
| GitHub Actions did not run                    | The repository had no remote during foundation work. Push to GitHub, confirm the workflow triggers on `main`/PRs and configure branch protection/required checks.                                                                             |

## 11. Current limitations

See `docs/research/tooling.md` for sources and current compatibility notes. Key limitations at foundation completion: no product integrations/tools were installed or exercised (Omega, Tirion, Claude Code CLI, SonarQube/Vortex); the TypeScript 7/6 lint split is transitional; Vortex entitlement/cost is unverified; the GitHub Actions workflow is statically validated and its commands run locally but not yet executed on GitHub; and no remote/security settings exist outside the repository.
