# Development workflow

This guide covers the engineering workflow for the Proofrail local control-plane slice. External
integrations (Omega, Tirion, GitHub remote writes, SonarQube/Vortex) remain deferred under ADR-0006;
keep changes inside the implemented slice unless a task explicitly starts a new integration slice
with an ADR and threat-model update.

## 1. Prerequisites and setup

- **Node.js 26.15 or newer in the 26.x Active LTS line** (`.nvmrc` pins `26.15.0`; `package.json`
  enforces `>=26.15.0 <27` with `engine-strict=true`).
- **pnpm 12.29.0** (pinned via `packageManager`; Corepack is not required).
- **Git** with configured author identity.
- **Sandbox backend:** macOS `sandbox-exec` (present by default) or Linux `bubblewrap` (`bwrap`)
  for real verification execution. Hosts without one still run everything else; verification runs
  fail closed with `SANDBOX_UNAVAILABLE` (tested).
- **No credentials, paid services or `.env` file are required.** For browser E2E locally, run
  `pnpm exec playwright install chromium` once if the browser is not already cached.

From a fresh clone:

```sh
pnpm install --frozen-lockfile
pnpm dev serve        # dashboard + API at http://127.0.0.1:4319
pnpm check            # format check, lint, typecheck, Vitest, build, build smoke
pnpm test:e2e         # Playwright browser + Axe tests (starts deterministic harness)
```

## 2. Commands

| Command             | Purpose                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| `pnpm dev serve`    | Run the CLI from TypeScript sources (`pnpm dev --help` for commands).          |
| `pnpm start serve`  | Run the built CLI from `dist/` (requires `pnpm build`).                        |
| `pnpm build`        | Clean `dist/`, compile TypeScript and copy UI assets into `dist/ui/`.          |
| `pnpm typecheck`    | TypeScript 7 `tsc --noEmit` for app/tests plus `tsconfig.e2e.json` (DOM lib).  |
| `pnpm lint`         | ESLint 10 + type-aware typescript-eslint strict rules, zero warnings.          |
| `pnpm format`       | Prettier write.                                                                |
| `pnpm format:check` | Prettier check.                                                                |
| `pnpm test`         | Vitest unit, storage/workflow/server/verification and CLI integration tests.   |
| `pnpm test:watch`   | Vitest watch mode.                                                             |
| `pnpm test:e2e`     | Playwright browser tests against a deterministic harness server.               |
| `pnpm smoke:build`  | Spawn built `dist/main.js serve` and verify API/UI assets + graceful shutdown. |
| `pnpm check`        | format:check → lint → typecheck → test → build → smoke:build.                  |

Targeted checks while iterating: `pnpm exec vitest run src/domain`, `pnpm exec vitest run
tests/cli.integration.test.ts`, `pnpm exec playwright test -g "runs verification"`, `pnpm exec tsc
--noEmit`, `pnpm exec eslint path/to/file.ts`. Always finish with `pnpm check` and `pnpm test:e2e`.

## 3. Runtime configuration and secrets

Supported variables (no others exist):

| Variable              | Accepted values / shape                                      | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |
| `PROOFRAIL_STORE_DIR` | Non-empty path, max 4096 chars                               | `.proofrail`  |
| `PROOFRAIL_HOST`      | Hostname or IP address                                       | `127.0.0.1`   |
| `PROOFRAIL_PORT`      | Integer 1–65535                                              | `4319`        |

- Scripts do **not** auto-load `.env`. Export variables or run `node --env-file=.env src/main.ts`.
- Invalid configuration prints offending variable names and schema messages to stderr, exits 1 and
  never echoes values. Keep that property when adding variables.
- Never commit `.env*` (only non-secret `.env.example`), tokens, keys, cookies, personal Claude
  settings, `.proofrail/` store state, or secret-bearing fixtures. Never print secrets in logs,
  errors, tests, CI output, commit messages or docs.
- Pino redaction is defense in depth; do not log raw environments, headers, request bodies or
  provider responses. Verification worker env is rebuilt from scratch and excludes host secrets.
- Target repository local private files (`.env*` except examples, `.envrc`, `.npmrc`, `.netrc`,
  `.pgpass`, `.ssh`, `.aws`, `.kube`, `.gnupg`, `.docker`, `.direnv`, `.omega`, `.proofrail`, local
  Claude settings) are excluded symmetrically from baseline/candidate manifests, workspace
  snapshots and draft patches. Paths whose parent directory is a symlink are rejected rather than
  followed. Keep exclusions symmetric and tested when changing them.
- `PROOFRAIL_STORE_DIR`/`--store`: new store directories are created owner-only (`0700`); an existing
  directory that is not owner-only is refused without changing its permissions.

## 4. Development loop

1. **Clarify scope.** Confirm whether the task touches the implemented local slice or starts a new
   external integration slice (which needs an ADR/threat-model gate first). Read `CLAUDE.md`, the
   relevant `.claude/rules/` file and docs before editing.
2. **Design when consequential.** For new dependencies, trust boundaries, persistence schema,
   external writes, auth/spend routes or structural changes, update/add an ADR first; update the
   threat model and docs with behavior.
3. **Slice the work.** Split into small, independently verifiable commits that leave checks passing.
4. **Test first / cover failure paths.** Add failing tests for behavior; cover invalid input,
   fail-closed sandbox behavior, corrupt baselines, fencing/recovery, stale/racy UI, adversarial
   paths and security-relevant edges. Never skip, weaken or delete trusted tests to pass.
5. **Implement within module boundaries.** Config/logging stay leaves; domain has no server/store
   knowledge; CLI/runtime compose; only CLI reads `process.env`/writes process streams. Use `.ts`
   specifiers and erasable syntax. Keep SQL parameterized; validate API inputs with Zod; keep UI
   CSP-compliant (no inline styles/scripts), accessible and layout-stable.
6. **Verify and inspect.** Run targeted checks while iterating, then `pnpm check` and
   `pnpm test:e2e`. For UI changes check screenshots/traces when useful. Inspect `git status`,
   `git diff` and the full staged diff; remove local artifacts (`test-results/`, `.proofrail/`).
7. **Record evidence.** Before committing or reporting, capture commit SHA, commands run, exit codes
   and limitations honestly. Never claim a check passed if skipped or failed.

## 5. Git and commit conventions

- Conventional Commits: `type(scope): summary`. Common types: `feat`, `fix`, `docs`, `chore`, `ci`,
  `refactor`, `test`, `build`, `perf`. Imperative subject, roughly ≤72 chars, no trailing period;
  explain why/trade-offs in the body wrapped around 72 chars.
- **Do not add AI co-author trailers** (`Co-authored-by: ...`). Do not claim tool authorship.
- One logical slice per commit; stage explicit paths instead of blind `git add -A`; never mix
  unrelated changes.
- **Never** use `--no-verify`, skip hooks, force-push, hard-reset shared work, rewrite shared
  history, or push without explicit human authorization. Preserve existing user changes; inspect
  before overwriting.
- Committing directly to `main` is acceptable for local competition setup; with a remote/collaborators
  use short-lived branches/PRs. Automation never merges or approves pull requests; humans review and
  merge.
- Before committing, `git diff --cached --check` should be clean and `git status` should show only
  intended files. After committing, confirm the working tree is clean and record the SHA.

## 6. Working with an automated agent

- Point agents at `CLAUDE.md` and `docs/ai/context-map.md`; read relevant `.claude/rules/` and docs.
- Keep permission prompts enabled. Do not run Claude Code with blanket bypasses or add them to
  project settings. The formatting hook, `.env*` denies, outside-dir blocks, push/merge prompts and
  read-only reviewers reduce accidental harm; they are not a sandbox for malicious repositories or
  compromised dev accounts.
- `.claude/agents/architecture-reviewer.md` and `security-reviewer.md` are **Claude Code development
  reviewers, not Proofrail runtime Omega agents**. They inspect files with `Read, Grep, Glob` only;
  supply them context they cannot gather via shell and verify findings yourself.
- Model/agent execution of target repositories is not implemented; verification runs only through
  the sandboxed verification runner.

## 7. Documentation and contract hygiene

- Update `docs/architecture/overview.md` when modules/behavior change; update `docs/product/brief.md`
  for scope/invariants, `docs/security/threat-model.md` for threats/controls,
  `docs/ai/context-map.md` for routing. Record consequential decisions as ADRs; do not rewrite
  accepted ADRs (supersede/amend via new ADR).
- Keep `CLAUDE.md` under 200 lines and routing-focused; put details in rules/docs/skills. Update
  repository contract tests when documented contracts change.
- Keep README quickstart/commands/limitations accurate and honest about what is implemented vs
  deferred.
