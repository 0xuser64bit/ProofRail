# Proofrail

Proofrail is a local-first test-integrity verification ledger and CI-repair control plane. It
records a trusted baseline of tests and verification inputs, snapshots a candidate change,
deterministically detects weakened/deleted/skipped tests or altered configuration/CI/quality gates,
executes the verification command inside required sandbox confinement, binds reproducible evidence
to the exact inputs, and requires an explicit human decision before generating a local draft handoff
bundle.

**Status: local control-plane slice (v0.2.0).** The CLI, HTTP API, live SSE stream, web dashboard,
SQLite store, integrity engine, sandboxed verifier, human approvals, and idempotent draft-bundle
outbox are implemented and tested. External integrations (Omega orchestration, Tirion/Claude
workers, GitHub remote writes, SonarQube/Vortex) are intentionally not implemented; see
[Scope and non-goals](#scope-and-non-goals).

## Requirements

- **Node.js 26.15 or newer in the 26.x Active LTS line** (`.nvmrc` pins `26.15.0`; engine range
  `>=26.15.0 <27` is enforced).
- **pnpm 12.29.0** (pinned in `package.json`; Corepack is not required).
- **Git** with configured author identity.
- **Sandbox backend for verification:** macOS `sandbox-exec` (present by default) or Linux
  `bubblewrap` (`bwrap`). Missing confinement fails closed; baselines, evidence review and the UI
  still work without it.
- **No credentials, paid services or `.env` file are required.** Everything runs locally on $0.

## Quick start

```sh
pnpm install --frozen-lockfile
pnpm dev serve                 # http://127.0.0.1:4319 dashboard + API
# or from a production build:
pnpm build && pnpm start serve
```

Open the URL printed in the structured log (`proofrail serve ...`), then:

1. **Repositories** → _Add repository_ (a local git repository path).
2. _Capture baseline_ at `HEAD` (tests, test config, CI workflows, quality gates, fixtures,
   manifests are fingerprinted; local `.env*`/credential files are never captured).
3. _Start verification_ with a candidate (`working-tree` or git ref) and verification command. The
   command runs inside sandbox confinement with a sanitized environment, no network, and writes
   limited to the run workspace.
4. Review findings and verification evidence. Clean runs are ready for approval; approving any run
   with integrity findings requires an explicit reviewer note (rejecting does not). Reject or retry
   as needed.
5. Approved runs generate a local draft handoff bundle (`draft-pr.md`, `evidence.json`,
   `candidate.patch`) once, idempotently. Proofrail never opens, approves or merges pull requests.

## CLI

| Command                                                                              | Purpose                                                                                                     |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `proofrail serve [--host h] [--port p] [--store dir]`                                | Start HTTP API, SSE stream and dashboard; graceful SIGINT/SIGTERM shutdown.                                 |
| `proofrail doctor [--json]`                                                          | Check config, store health, git and sandbox readiness.                                                      |
| `proofrail repo add <path>` / `repo list`                                            | Register/list local git repositories.                                                                       |
| `proofrail baseline capture --repo <p> [--ref HEAD] [--json]`                        | Capture immutable trusted baseline manifest.                                                                |
| `proofrail verify --repo <p> --command <cmd> [--candidate working-tree\|ref] ...`    | Snapshot candidate, analyze integrity, run sandboxed verification. Exit 0 passed, 3 needs review, 1 failed. |
| `proofrail runs list [--status s] [--repo p] [--limit n]` / `runs show <id>`         | Inspect runs and evidence.                                                                                  |
| `proofrail review <runId> --decision approve\|reject --reviewer <name> [--note ...]` | Append-only human decision; note required when findings need approval.                                      |
| `proofrail promote <runId>`                                                          | Idempotently generate the draft bundle for an approved run.                                                 |

All query commands support `--store <dir>`, `--json`, and `--help`; `--help`/`--version` work
without valid configuration. Human output goes to stdout; CLI logs go to stderr so `--json` stays
machine-readable.

## What the integrity engine checks

The deterministic policy (versioned in `src/domain/policy.ts`, 19 rules) compares the candidate
against the trusted baseline manifest:

- **Tests:** code files under test directories (`tests/`, `__tests__/`, `spec/`, `e2e/`) and
  test-pattern files are protected. Deleted files, removed test cases (multi-set title diff), added
  skip/todo/focus/conditional directives (`it.skip`, `it.concurrent.skip`, `it.skipIf`,
  `describe.only`, `xit`, `fit`, Python/Go/Rust/Java markers, module-level `pytestmark`), decreased
  assertion counts, and any modified existing test file require explicit human review.
- **Protected inputs:** changed/deleted/added test runner and TypeScript configs (including JSON
  runner configs, Prettier/coverage/lint configs), CI workflows, quality-gate configs,
  fixtures/snapshots, all `package.json` scripts and embedded runner/coverage/execution config, and
  build/test manifests (`Makefile`, `GNUmakefile`, `justfile`, `pyproject.toml`, `setup.cfg`,
  `setup.py`, `Cargo.toml`, `pom.xml`, Gradle, `composer.json`, `Pipfile`, `Gemfile`, workspace and
  task-runner configs). Newly added CI or quality-gate configs require review too.
- **Advisory changes:** lockfile and dependency-manifest changes outside protected scripts/config,
  and added lockfiles. Approving any run with findings still requires a reviewer note.
- **Fail-closed behavior:** missing/corrupt baseline manifests, invalid revisions, unsafe paths,
  symlink-traversing snapshot paths, working-tree drift after verification, oversized repos,
  unavailable sandbox, timeouts, and unexpected errors stop the run/promotion with structured error
  codes and evidence.

New test files and assertions are additive and allowed unless they contain skip/focus directives.

## Verification isolation and evidence

- Candidate working trees are snapshotted into a fresh temp workspace: only git-tracked/untracked
  non-ignored files plus root `node_modules` are copied; `.git`, `.proofrail`, `.env*` except
  examples, `.npmrc`, `.netrc`, `.pgpass`, `.ssh`/`.aws`/`.kube`/`.gnupg`/`.docker` credential paths
  and local Claude/Omega configs are excluded. Paths whose parent directory is a symlink are
  rejected as unsafe instead of following them outside the repository.
- Commands execute via `/bin/sh -c` inside:
  - **macOS `sandbox-exec`**: deny network, deny writes outside the run directory, deny reads of
    host home directories and sensitive system paths, sanitized env (`HOME`/`TMPDIR` in run dir).
  - **Linux `bwrap`**: new namespaces, read-only minimal root, private network namespace, writable
    run directory only, cleared environment.
  - If neither backend is available, runs fail with `SANDBOX_UNAVAILABLE`; there is no unsandboxed
    fallback.
- Output is capped (32 KB per stream), ANSI/control-stripped, and redacts common credential shapes
  (Bearer/Basic auth, GitHub/AWS/OpenAI-style keys, JWTs, PEM private keys, URL credentials, and
  secret-named assignments). Timeout/cancellation kill the process group and force-settle promptly
  if a detached descendant keeps stdio pipes open.
- Runs execute in a durable SQLite workflow with leases and fencing tokens, heartbeat renewal,
  cancellation, graceful shutdown release, and crash recovery that only reclaims expired leases or
  dead owner PIDs (safe alongside another local process sharing the store).
- Every completed run records hashed evidence entries: baseline manifest digest, candidate snapshot
  digest, integrity report digest, verification result/tool versions, and later approval/promotion
  records. Artifacts record SHA-256 digests and are re-verified on download.
- Promotion uses an outbox row keyed by `draft-bundle:<runId>` and atomic file writes, so retries
  and crashes do not duplicate bundles or artifact records. Working-tree promotions re-scan the
  candidate manifest digest before and after artifact generation and fail closed if the working
  tree changed after verification; patch exclusions come from the same case-insensitive
  private-file classifier used for snapshots.

## Security model

- Server binds `127.0.0.1` by default; state lives in an owner-only store directory
  (`mode 0700`, DB/artifacts `0600`) outside Git (`.proofrail/` ignored). New store directories are
  created `0700`; existing directories that are not owner-only are refused without changing their
  permissions.
- API input is validated with strict Zod schemas; bodies capped at 64 KB; JSON content type
  required; cross-origin and `Sec-Fetch-Site: cross-site` mutations rejected; loopback Host/port
  validated against DNS rebinding; no CORS headers.
- Responses set strict CSP (`default-src 'self'`, no inline style/script), nosniff, frame denial,
  no-referrer, same-origin resource policy and permissions policy. Conditional GET uses ETags;
  JSON/static/artifact responses compress with Brotli/gzip.
- SSE streams cap clients (64), bound buffered data, dedupe per-client event ids, replay on
  `Last-Event-ID`, and poll the shared store so another local CLI/server process's events reach
  connected dashboards.
- Logs are structured Pino JSON with redaction as defense in depth; configuration errors name the
  variable and expected shape without echoing values.

## Architecture

```text
src/
  main.ts -> cli.ts          CLI composition root, serve lifecycle, commands, exit codes
  runtime.ts                 store + processor + server wiring, startup/close, promotion recovery
  app-info.ts                name/version constants (tested against package.json)
  config/env.ts              Zod boundary config (no value echo)
  logging/logger.ts          Pino JSON logger with redaction
  domain/
    files.ts                 file classification, safe paths, private-file exclusions
    git.ts                   git plumbing, blob reader, ref validation
    manifest.ts              trusted/candidate manifests, snapshots, workspace materialization
    test-parser.ts           deterministic test/assertion/skip metadata + package scripts
    policy.ts                versioned integrity rulebook
    integrity.ts             deterministic baseline-vs-candidate analyzer
    repo-inspect.ts          suggested verification command detection
  storage/
    database.ts              node:sqlite schema/migrations, owner-only store
    store.ts                 repositories, baselines, runs, steps, evidence, decisions, outbox, SSE events
  verification/
    sandbox.ts               backend detection, Seatbelt/bubblewrap invocation, sanitized env
    runner.ts                timeout/abort/output-bounded command execution + output redaction
  workflow/
    processor.ts             durable leased run execution, recovery, cancellation, evidence
    promotion.ts             draft bundle generation, outbox idempotency, artifact integrity
  server/
    server.ts                HTTP routes, SSE hub, artifact downloads, security headers
    http.ts                  JSON/body/ETag/compression/error helpers
    validation.ts            strict API schemas
    static.ts                in-memory ETag/compressed static asset serving
  ui/                        framework-free dashboard (index.html, styles.css, core.js, app.js, theme.js)
```

Dependency direction: `config` and `logging` are leaves; `domain` has no server/store/UI knowledge;
`storage` depends on domain types; `verification` is independent; `workflow` composes domain +
storage + verification; `server` composes storage/workflow/static; `runtime` composes all; only
`cli.ts` reads `process.env` and writes process streams. `src/app.ts` was removed when the run-once
shell was replaced by the product runtime.

## Commands and configuration

| Script              | Purpose                                                                |
| ------------------- | ---------------------------------------------------------------------- |
| `pnpm dev`          | Run the CLI from TypeScript sources (`pnpm dev serve`).                |
| `pnpm start`        | Run the built CLI from `dist/` (`pnpm start serve`).                   |
| `pnpm build`        | Clean `dist/`, compile TypeScript, copy UI assets.                     |
| `pnpm typecheck`    | TS 7 `tsc --noEmit` for app/tests plus e2e tsconfig (DOM types).       |
| `pnpm lint`         | ESLint 10 + typescript-eslint strict typed rules (zero warnings).      |
| `pnpm format`       | Prettier write.                                                        |
| `pnpm format:check` | Prettier check.                                                        |
| `pnpm test`         | Vitest unit, storage, workflow, server, sandbox/runner and CLI tests.  |
| `pnpm test:e2e`     | Playwright browser + Axe tests against a deterministic harness server. |
| `pnpm smoke:build`  | Verify built `dist/` CLI, server and UI assets serve correctly.        |
| `pnpm check`        | format:check → lint → typecheck → test → build → smoke:build.          |

| Variable              | Accepted values / shape                                      | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |
| `PROOFRAIL_STORE_DIR` | Non-empty path, max 4096 chars                               | `.proofrail`  |
| `PROOFRAIL_HOST`      | Hostname or IP address                                       | `127.0.0.1`   |
| `PROOFRAIL_PORT`      | Integer 1–65535                                              | `4319`        |

## Scope and non-goals

**Implemented:** trusted baselines, deterministic test-integrity rules, independent sandboxed
verification, durable recoverable runs with idempotent draft bundles, human review decisions,
structured evidence, HTTP API/SSE/dashboard, CLI, tests and CI.

**Not implemented (do not invent placeholders):**

- Omega orchestration/model-provider configuration and Tirion/Claude worker execution.
- GitHub remote monitoring, webhooks, branch pushes, PR creation or comments.
- SonarQube/Vortex API/MCP integration, quality-gate automation or credentials.
- Paid services, API credits or subscriptions (budget remains $0; Claude Pro subscription auth is
  never silently replaced by metered `ANTHROPIC_API_KEY` billing).

External integrations each need a dedicated slice with an ADR, threat-model update, trust-boundary
controls and hermetic tests.

## Testing

- Unit/integration tests are hermetic (temp directories, local git fixtures, real SQLite, real
  sandbox execution where a backend exists; fail-closed behavior is asserted when absent).
- Playwright E2E verifies real UI flows, live SSE updates, approvals/promotions, offline/reconnect,
  error recovery, mobile layout and Axe accessibility scans in light and dark themes. The browser
  harness replaces only process-execution with a deterministic verifier so coverage works on hosts
  without `sandbox-exec`/`bwrap`; the real sandbox runner is covered by Vitest.
- Run `pnpm check` before committing. Run `pnpm test:e2e` for UI changes.

## Known limitations

- Verification sandbox backends are implemented for macOS `sandbox-exec` (deprecated by Apple but
  functional here) and Linux `bubblewrap`; the Linux invocation is structurally unit-tested but was
  not executed on this macOS host. Hosts lacking both fail closed. Timeout/cancel force-settle the
  control plane promptly, but a detached descendant that creates a new session on macOS may outlive
  the command until it exits; Linux `bwrap` uses a PID namespace. Resource limits are not strict
  CPU/memory/disk quotas.
- Working-tree snapshots reject symlink-traversing paths and copy root `node_modules` symlinks
  as-is; a local `node_modules` entry can still point at host paths readable inside the sandbox
  rules (home/temp trees are denied).
- The working-tree snapshot copies root `node_modules` but not nested monorepo `node_modules`
  directories; git-ref checkouts run without installed dependencies.
- Git submodules are recorded as gitlink hashes but their contents are not materialized or parsed.
- Test/assertion parsers are deterministic heuristics for common JS/TS, Python, Go, Rust and JVM
  test layouts; existing test file modifications always require human review regardless.
- SQLite storage is protected by filesystem permissions, not at-rest encryption.
- Draft bundles are local files; no remote GitHub PR is created. Custom stores placed inside a target
  repository should be gitignored so they are not included in working-tree snapshots. Draft markdown
  is served as `text/plain`, but untrusted repository names or test titles can appear in the local
  markdown; view it in a sanitizing renderer.
- Browser E2E coverage is Chromium-only; Firefox/WebKit compatibility and formal load/performance
  testing are not covered.

## License

Private and proprietary (`UNLICENSED`). All rights reserved.
