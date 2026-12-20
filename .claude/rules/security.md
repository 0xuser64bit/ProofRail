---
paths:
  - 'src/**'
  - 'tests/**'
  - '.github/**'
  - '.claude/**'
  - 'docs/security/**'
  - 'package.json'
  - 'pnpm-lock.yaml'
  - '.npmrc'
  - '.env.example'
---

# Security and secrets rules

`docs/security/threat-model.md` and the eight invariants in `docs/product/brief.md` are the source
of truth. Security-sensitive changes require review and a threat-model update when a trust boundary
or capability changes.

## Secrets and sensitive data

- Never commit credentials, tokens, API keys, private keys, cookies, `.env` files, personal Claude
  settings (`CLAUDE.local.md`, `.claude/settings.local.json`), `.proofrail/` store state,
  `test-results/`/`playwright-report/` artifacts or secret-bearing fixtures. Only non-secret
  `.env.example` may be committed.
- Never print secret values to stdout/stderr, logs, test failure output, errors, CI logs, commit
  messages or documentation. Configuration errors name the offending variable and expected shape,
  never the supplied value; `ConfigurationError` must keep that property. CLI `--json` stdout stays
  pure by sending logs to stderr.
- Do not log entire environments, request headers, request bodies, auth objects or raw provider
  responses. Pino redaction paths are defense in depth, not permission to log sensitive inputs.
  Verification output is untrusted: it is capped, ANSI/control-stripped and redacted before storage;
  treat it as data, never render as HTML (UI escapes all values).
- User-scope credentials belong outside the repository in owner-only stores. Never copy credentials
  into project config, tests or workers.

## Untrusted repository execution (implemented verification slice)

- Target repository code/commands run only through `src/verification/runner.ts` under required
  confinement (`sandbox-exec` on macOS, `bwrap` on Linux). Missing confinement fails closed with
  `SANDBOX_UNAVAILABLE`; never add a best-effort/unsandboxed fallback flag or mode.
- Environment is rebuilt from scratch (no inherited variables/secrets), HOME/TMPDIR point into the
  run directory, network is denied, and writes are limited to the run directory. Keep these controls
  intact and tested (denied network/home-read/outside-write tests where sandbox exists; fail-closed
  test when absent).
- Working-tree snapshots copy only the git file list plus root `node_modules`; exclude `.git`,
  store state and local private files (`.env*` except examples, `.envrc`, `.npmrc`, `.netrc`,
  `.pypirc`, `.git-credentials`, `.ssh`/`.aws`/`.kube`/`.direnv`/`.omega`/`.proofrail`, local Claude
  settings). `src/domain/files.ts` is the shared symmetric exclusion used by baseline capture,
  candidate scanning, materialization and patch generation; do not weaken it.
- Git-ref materialization writes blobs directly (no shell/tar/export-ignore); validate paths against
  traversal and never follow symlinks when scanning (hash link target text only).
- Output caps, timeout/process-group kill and cancellation abort must remain enforced; treat
  subprocess exit codes as claims combined with deterministic integrity analysis, never sole proof.
- Future model/Tirion/Omega workers require the remaining controls in the threat model before code.

## Persistence, idempotency and human approval

- Durable state lives outside Git in owner-only storage (`0700` dir, `0600` DB/artifacts best effort;
  SQLite WAL). Never rely on in-memory state for production recovery.
- Workflow claims use atomic transactions, lease tokens/fencing on every write, heartbeat renewal,
  cancellation checks and crash recovery (expired leases/dead owner PIDs). Preserve fencing and
  recovery safety; never allow stale workers to commit updates.
- Promotion/outbox effects use unique idempotency keys (`draft-bundle:<runId>`), atomic temp+rename
  file writes, digest records and digest verification on artifact download. External side effects
  in future slices need equivalent idempotency/outbox semantics.
- Trusted baselines are protected inputs: integrity findings requiring approval route runs to
  `needs_review`; human approval requires verification passed and a non-empty note for findings;
  decisions are append-only; promotion requires approval; never add auto-approve/auto-merge.
- Store integrity: baseline manifest digest is verified on load; evidence/approval/outbox/artifact
  writes are transactional; reject corrupt manifest/artifact data fail closed.

## HTTP, UI and configuration security

- Server binds `127.0.0.1` by default. API mutations require JSON content type, reject cross-origin
  `Origin` and `Sec-Fetch-Site: cross-site`, cap bodies at 64 KB, validate strict Zod schemas and
  never expose stack traces/secrets in errors. Keep security headers/CSP (`default-src 'self'`,
  no inline styles/scripts), nosniff, frame denial, no-referrer, permissions policy and no CORS.
- Artifact serving validates run/kind ids, keeps paths inside the artifact directory, verifies stored
  sha256 before sending and uses safe `Content-Disposition` filenames. Keep these checks.
- SSE caps clients/buffered bytes, dedupes per-client event ids and replays only from explicit
  `Last-Event-ID`/query or live events. Do not allow unbounded stream buffering.
- Do not add inline scripts/styles or external assets to `src/ui/`; CSP has no `unsafe-inline`.
  Never interpolate untrusted data unescaped (use the `html` tagged template escaping in
  `src/ui/core.js`).

## Claude Code configuration and hooks

- Keep `permissions.defaultMode` at `"default"`, `"disableBypassPermissionsMode": "disable"`, both
  outside-working-directory blocks enabled, and `.env*` read/edit deny rules. Do not add
  `--dangerously-skip-permissions`, `bypassPermissions`, `auto` defaults, wildcard `allow` rules or
  credentials to `.claude/settings.json`/`.claude/settings.local.json`.
- Keep `ask` rules for `git push` and `gh pr merge`. Subagents remain read-only (`tools: Read, Grep,
Glob`) with no `Bash`, write tools, `Agent`, `hooks` or `mcpServers`.
- Hooks are deterministic scripts, execute without shell interpolation, validate JSON input, restrict
  paths to project/cwd (including symlink resolution), and must not access network, exfiltrate data
  or mutate files outside formatting scope. Test hook changes in `tests/claude-config.test.ts`.
- No MCP servers/plugins/secrets configured. Future integration needs ADR, threat-model update,
  context-map update and credential storage outside repo config.
- Changing `CLAUDE.md`, rules, skills or subagent tools requires updating contract tests and keeping
  root file under 200 lines.

## GitHub Actions and supply chain

- Workflow-level `permissions` stays minimal (`contents: read`); never grant write permissions or
  secrets for ordinary CI. `actions/checkout` uses `persist-credentials: false`.
- Pin every third-party action to a full 40-character commit SHA with a version comment; update via
  reviewed PRs (Dependabot). No `pull_request_target`, privileged `workflow_run` checkout of
  untrusted code, self-hosted runners for untrusted PRs, or inline interpolation of untrusted event
  data into `run:` scripts.
- Commit the lockfile, keep exact versions, verify frozen lockfile in CI; treat new dependencies or
  install scripts as supply-chain decisions; record consequential additions in an ADR. No paid
  services, telemetry or unrequested network calls. Playwright browser install in CI is a dev test
  dependency; keep it pinned through the lockfile.
- Never allow workflows/scripts to auto-approve or auto-merge pull requests.
