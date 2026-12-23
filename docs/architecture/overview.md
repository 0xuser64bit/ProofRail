# Architecture overview

## 1. Implemented local control-plane slice (v0.2.0)

The repository is a single MIT-licensed, npm-private package (`proofrail`) on Node.js 26 Active LTS
with pnpm 12. The control plane and keyless tests run locally without external runtime services; live
Night Shift runs connect to a model provider, Tirion, and SonarQube.

### Module map

```text
src/
  main.ts              Process entry: sets exitCode from runCli().
  cli.ts               Composition root: command parsing, serve lifecycle, JSON/human output.
  runtime.ts           Wires SQLite store, run processor, HTTP/SSE server; start/close.
  app-info.ts          Application name/version constants (verified against package.json).
  config/env.ts        Leaf: loadConfig(env), ConfigurationError (Zod boundary, no value echo).
  logging/logger.ts    Leaf: createLogger(settings, destination) Pino JSON + redaction.
  domain/
    files.ts           File classification, safe relative paths, private credential exclusions.
    git.ts             Git plumbing, ref validation, tree listing, streaming blob reader.
    manifest.ts        Baseline/candidate manifests, snapshots, materialization, digests.
    test-parser.ts     Test titles/assertions/skips/directives, package script extraction.
    policy.ts          Versioned deterministic rulebook (19 rules, categories/severities).
    integrity.ts       Baseline-vs-candidate analysis, findings, counts, report digest.
    repo-inspect.ts    Suggested verification command from repository metadata.
  storage/
    database.ts        node:sqlite schema v2 migrations, owner-only store dir/file.
    store.ts           Typed store: repos, baselines/files, runs/steps, evidence, approvals,
                       outbox, artifacts, event log; leases, fencing, recovery transactions.
  verification/
    sandbox.ts         Backend detection (sandbox-exec/bwrap/none), profiles/invocations, env.
    runner.ts          Timeout/abort/output-bounded execution, redaction, tool versions.
  workflow/
    processor.ts       Durable worker: claim/lease/heartbeat/recovery, steps, cancellation.
    promotion.ts       Idempotent draft bundle artifacts + outbox processing.
  nightshift/
    cli.ts             Night Shift command parsing and live dependency wiring.
    config.ts          Secret-safe live configuration parsing.
    sonar.ts           Bounded SonarQube issue/gate client + work-order validation.
    retry.ts           Retries for SonarQube reads.
    candidate.ts       Commits the exact change in a throwaway clone for analysis.
    sonar-analysis.ts  Runs the scanner on that commit and reads its gate and issues.
    gate.ts            Candidate gate workflow: verdict, one rework, second analysis.
    gate-cli.ts        Runs the gate for one completed shift.
    worker.ts          Omega-supervised headless Tirion process and persisted sessions.
    verify.ts          Sanitized Proofrail CLI verification adapter.
    journal.ts         Atomic checkpoints, timestamped events, reports, and summaries.
    model.ts           Claude Code local-subscription Omega model provider.
    workflow.ts        Two-agent Omega graph, tool journal, memory, and outcome policy.
    schedule.ts        Sequential unattended watch loop with heartbeats and failure records.
    recovery.ts        Finds and claims an interrupted shift.
    handled.ts         Skips issues already fixed and waiting, or that failed twice.
    progress.ts        Live progress lines for the terminal.
    night.ts           Reads the logs of a whole night.
    night-report.ts    Renders the morning report as HTML and Markdown.
    report-cli.ts      Writes, sends or speaks the morning report.
    deliver.ts         Posts the report to a Slack or Discord webhook.
    voice.ts           Speaks the report with macOS say.
    demo.ts            Keyless real-SIGKILL child-process recovery proof.
  server/
    server.ts          HTTP routes, SSE hub, artifact serving with digest checks.
    http.ts            JSON/bodies/ETag/gzip/br/security headers/errors/origin checks.
    validation.ts      Strict Zod schemas for API inputs/query params.
    static.ts          In-memory static asset map with ETag/compression and CSP-safe serving.
  ui/                  Framework-free dashboard: index.html, styles.css, theme.js, core.js, app.js.
```

### Dependency direction

- `config/env.ts` and `logging/logger.ts` are leaves.
- `domain/*` is pure-ish domain logic (Node built-ins + git subprocesses + filesystem scanning); it
  does not import storage, server, workflow or UI.
- `storage/*` imports domain types; `verification/*` is independent; `workflow/*` composes domain,
  storage and verification; `server/*` composes storage, workflow promotion and static assets.
- `runtime.ts` is the application composition root; `cli.ts` is the process edge. `nightshift/cli.ts`
  receives the environment from `cli.ts` and lazily loads Omega only for night-shift commands.
- Modules use `.ts` relative imports so Node executes TypeScript sources directly; `tsc` rewrites
  imports to `.js` in `dist/` and `scripts/copy-ui.mjs` copies UI assets to `dist/ui/`.

### Runtime behavior

- `proofrail` with no arguments prints usage and exits `0`; `--help`/`-h`/`help` and
  `--version`/`-v` work without valid configuration.
- Unknown commands/options exit `2` with command usage; invalid configuration exits `1` with
  variable names and schema messages only (never supplied values).
- `proofrail serve` starts the HTTP server (default `127.0.0.1:4319`) and durable run processor,
  recovers pending promotions, and shuts down gracefully on SIGINT/SIGTERM (exit `0`).
- `proofrail verify` runs a processor in-process, enqueues a run, waits for completion, and exits
  `0` (passed), `3` (needs_review), or `1` (failed/cancelled/error). Logs go to stderr so `--json`
  stdout stays pure.
- `proofrail baseline capture` resolves a git ref to a commit and captures the immutable manifest.
- `proofrail review` records append-only human decisions (a note is required when approving any
  integrity finding; rejection does not require one); `promote` generates the idempotent local
  draft bundle.

### Configuration

| Variable              | Accepted values                                              | Default       |
| --------------------- | ------------------------------------------------------------ | ------------- |
| `PROOFRAIL_ENV`       | `development`, `test`, `production`                          | `development` |
| `PROOFRAIL_LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`        |
| `PROOFRAIL_STORE_DIR` | Non-empty path (max 4096 chars, no NUL)                      | `.proofrail`  |
| `PROOFRAIL_HOST`      | Hostname or IP address                                       | `127.0.0.1`   |
| `PROOFRAIL_PORT`      | Integer 1–65535                                              | `4319`        |

Strict parsing at the boundary; unknown env vars ignored; CLI `--store`/`--host`/`--port` override
for commands that accept them. These variables hold no secrets. Night Shift settings, including the
secrets `SONAR_TOKEN` and `PROOFRAIL_REPORT_WEBHOOK`, are read only by `src/nightshift/` and are listed in
`.env.example`.

### Storage schema (SQLite, WAL, schema v2)

`repositories`, `baselines`, `baseline_files` (path, kind, mode, size, sha256, parsed metadata),
`runs` (inputs, candidate binding, status/stage, verification outputs/flags, integrity report and
digest, lease owner/token/expiry, timestamps, promotion timestamp), `run_steps` (checkpoint/timeline
status), `run_evidence` (hashed per-attempt payloads, cleared when a run is requeued),
`run_approvals` (append-only human decisions), `outbox` (unique idempotency key, attempts,
result/error, promotion lease owner/expiry),
`artifacts` (filename, path, bytes, sha256), `run_events` (SSE replay log, pruned). Schema v2 adds
outbox lease columns so concurrent or crash-interrupted promotions are fenced and reclaimable.
New store directories are created `0700`; existing directories that are not owner-only are refused
without changing permissions. DB/artifact files are `0600` on a best-effort basis.

### Run state machine

`queued → running (prepare → integrity → verify → finalize) → passed | needs_review | failed |
cancelled`; `passed | needs_review → approved | rejected` (human decision, requires verification
passed; note required when approving any finding; rejection does not require a note);
`approved → promoted` (idempotent outbox/artifact generation, tracked by `promoted_at`). Retry
creates a new queued run with `retry_of` from `failed`, `cancelled` or `rejected`. Claims increment
`lease_token`; heartbeat renewals and every write are fenced on
`(status='running', lease_owner, lease_token)`. Startup/periodic recovery requeues expired leases,
dead owner PIDs (parsed from default `proofrail:<pid>:<nonce>` owner ids) or unparseable owner
leases, and compares the observed owner/token/expiry snapshot before requeueing so a concurrent
claim or renewal is not stolen; graceful stop releases active runs back to `queued` or finalizes
them as `cancelled` when cancellation was requested. Promotion lease reclaim uses the same
expected-expiry fencing.

### HTTP API summary

- `GET /api/health`, `GET /api/overview`, `GET /api/policy` (health no-store; overview/policy ETag)
- `GET|POST /api/repos`, `GET /api/repos/:id`, `POST /api/repos/:id/baselines`
- `GET /api/baselines`, `GET /api/baselines/:id`, `GET /api/baselines/:id/files?q=&kind=&limit=&offset=`
- `GET|POST /api/runs`, `GET /api/runs/:id`, `GET /api/runs?status=&repoId=&limit=&offset=`
- `POST /api/runs/:id/cancel|retry|approval|promote`
- `GET /api/runs/:id/artifacts/:kind` (`draft-pr`, `evidence`, `patch`; digest-verified, compressed)
- `GET /api/events` (SSE with `Last-Event-ID`/`lastEventId` replay and cross-process store polling)
- `GET /` and `/assets/*` (in-memory ETag/compressed static UI; strict CSP/security headers)

### Verification and test integrity

Baselines capture git trees without invoking the shell: `git ls-tree -z` plus a streaming
`git cat-file --batch` reader computes SHA-256 for every tracked file, skipping local private/secret
files (`.env*` except examples, `.npmrc`, `.netrc`, `.pgpass`, `.ssh`, `.aws`, `.kube`, `.gnupg`,
`.docker`, `.proofrail`, etc.). Code files under test directories and test-pattern files store
sorted test titles, assertion counts, skip/focus counts and line counts; package.json stores all
scripts plus embedded runner/coverage/execution config. Working-tree candidates copy the git file
list plus root `node_modules` into a temp workspace (never `.git` or local private files) and reject
paths whose parent directory is a symlink; git-ref candidates materialize blobs directly (no
tar/export-ignore surprises). The same parser/classifier applies to both sides so differences are
deterministic. The policy marks any existing test file modification/deletion, removed test case,
added skip/focus/conditional directive, lowered assertion count, or protected
config/CI/gate/fixture/package-script/build-manifest change as approval-requiring; findings carry
stable rule ids, severity, evidence and a run report digest.

Execution occurs in a fresh temp base directory resolved to real paths:
`sandbox-exec` profile (macOS) denies network, writes outside run dir, reads of host home/sensitive
paths; `bwrap` (Linux) uses namespaces + minimal read-only binds + private network + cleared env.
Environment is rebuilt from scratch (no inherited secrets), output is capped/redacted, timeouts and
cancellation kill the process group and force-settle promptly if a detached descendant holds stdio
pipes open, and missing confinement returns `SANDBOX_UNAVAILABLE`.

### Promotion/evidence

Draft bundles are written atomically under `<store>/artifacts/<runId>/`: `draft-pr.md` (summary,
findings, verification output, human decision, never-merge notice), `evidence.json`
(`proofrail.evidence.v1`: run/baseline/candidate/integrity/approvals/evidence/steps), and
`candidate.patch` (bounded, includes untracked working-tree files; generated with `git diff` and
excludes private/unsafe paths using the shared classifier). Working-tree promotions re-scan the
candidate manifest digest before and after artifact generation and fail closed if the working tree
drifted from the verified candidate. Promotion claims the outbox row with a renewable owner lease,
writes artifacts atomically, and records artifact sha256/bytes, outbox result and a single
`draft_bundle` evidence row in one fenced transaction; repeated or concurrent calls return the
existing artifacts without duplicating work or evidence, and stale dead-owner leases are reclaimed
on recovery only when the observed owner/expiry is still current.

### Testing and quality gates

- Vitest: unit tests beside modules under `src/**/*.test.ts`; process-level CLI and repository CI
  contract tests under `tests/**/*.test.ts`. Verification tests cover real macOS sandbox denial
  checks, fail-closed absence, and structural `bwrap` invocation checks (the Linux path still needs
  execution on a Linux host).
- Playwright (`pnpm test:e2e`): real browser flows against a harness server using the real runtime,
  store, integrity engine, workspace snapshots, SSE and UI with a deterministic verification-command
  double; Axe accessibility scans in light/dark themes and dialog states.
- `pnpm check` runs Prettier check, ESLint (zero warnings), TypeScript 7 typecheck for app/tests and
  `tsconfig.e2e.json`, Vitest, production build (with UI copy), and `pnpm smoke:build` serving dist.

## 2. Night Shift integration

ADR-0009 defines the implemented Omega + Tirion + SonarQube slice. Two tool-less Omega agents select a
validated issue and write the evidence report; host-owned tools fetch SonarQube data, supervise Tirion,
and invoke the independent Proofrail verifier. Synchronous full checkpoints and a file tool journal are
stored under a stable shift directory. A real child-process SIGKILL test proves completed-superstep
resume, while the watch loop supplies sequential unattended execution and heartbeat logs.

A shift reads the current project gate, which says nothing about an uncommitted change. The candidate
gate, run by `nightshift start` and `nightshift gate`, commits the exact change in a throwaway clone and
has SonarQube analyse that commit. Code decides whether the change is cleared or held, and one rework is
allowed. See the [Night Shift runbook](../nightshift.md#the-candidate-gate).

The integration does not create GitHub branches or pull requests, approve or merge, or change quality
gates. Remote CI ingestion and draft PR creation remain future slices with their own least-privilege,
idempotency, and trust-boundary design.
