# Proofrail threat model

- **Status:** Living document for the local control-plane slice (v0.2.0). External integrations
  (Omega, Tirion, GitHub, SonarQube/Vortex) do not exist yet.
- **Last reviewed:** 2026-12-20
- **Scope:** This repository, its local control plane (CLI/API/UI/SQLite store/integrity engine/
  sandboxed verifier), CI and the trust boundaries future integrations must respect.

> **Read this first.** The implemented slice records trusted baselines, deterministically checks
> test integrity, runs verification commands inside required sandbox confinement (macOS
> `sandbox-exec` or Linux `bwrap`), stores hashed evidence and human decisions, and generates local
> draft handoff bundles through an idempotent outbox. It does **not** implement autonomous coding
> workers, Omega orchestration, GitHub remote writes, SonarQube/Vortex, or any paid service.
> Controls listed below as present are verified by tests where noted; controls listed as required
> for future capabilities are not implemented. Documentation and prompts are not security
> boundaries.

## Security objectives and invariants

Proofrail's eight architectural invariants are the security objectives for every slice. See
`docs/product/brief.md` for full rationale.

| ID  | Invariant                         | Security objective                                                                              |
| --- | --------------------------------- | ----------------------------------------------------------------------------------------------- |
| I1  | Test integrity preserved          | Existing trusted regression tests cannot be silently weakened, deleted or disabled.             |
| I2  | Quality gates never gamed         | SonarQube quality gates cannot be bypassed or weakened to manufacture success.                  |
| I3  | Independent verification          | Candidate changes are verified independently of the worker's claims.                            |
| I4  | Recoverable, idempotent execution | Workflows recover from crashes and external side effects do not duplicate or corrupt outcomes.  |
| I5  | Untrusted code isolated           | Untrusted repository code executes only in an appropriately isolated environment (fail closed). |
| I6  | Secrets isolated                  | Secrets are never exposed to repository-executing workers or committed.                         |
| I7  | Human approval                    | Pull requests remain subject to human approval; there is no automatic merge or self-approval.   |
| I8  | Reproducible evidence             | Important engineering claims have reproducible, provenance-backed evidence.                     |

## Assets

| Asset                                                                         | Why it matters                                                                                                                                                                          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target repository source, history and CI configuration                        | Compromise changes code or how it is verified; unauthorized writes can inject changes or damage branches.                                                                               |
| Trusted test baselines and verification inputs                                | Tests, test configuration, mocks, fixtures, coverage thresholds and expected behavior define what "fixed" means. Tampering destroys the product's signal.                               |
| SonarQube quality-gate definitions, profiles, exclusions and analysis results | Gate integrity is the independent quality/security signal; weakening it manufactures false success.                                                                                     |
| Credentials and keys                                                          | GitHub tokens/App keys, SonarQube tokens, model/subscription credentials, Omega store encryption keys, signing keys and cloud identities can be abused or sold.                         |
| Compute environments and networks                                             | Developer workstations, CI runners, orchestration hosts and worker sandboxes can be used for cryptomining, lateral movement, data theft or denial of service if untrusted code escapes. |
| Evidence and audit records                                                    | Run logs, command outputs, gate reports, commit bindings and PR evidence are used to justify human decisions; tampering or loss undermines trust.                                       |
| Human merge authority and draft PR state                                      | The final control preventing unreviewed or harmful code from entering a protected branch.                                                                                               |
| Budget and subscription state                                                 | The $0 additional-spend rule and the user's Claude Pro subscription must not be converted into silent metered API or subscription charges.                                              |

## Actors, adversaries and trust boundaries

| Actor / component                                                         | Trust posture                                 | Capabilities and concerns                                                                                                                                                                          |
| ------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target repository content (code, tests, configs, logs, issues, PR text)   | Untrusted input                               | May contain malicious build scripts, test-runner hooks, dependency confusion, path/symlink attacks, resource exhaustion, secrets in logs, and prompt injection aimed at coding agents.             |
| External contributor / PR author                                          | Untrusted or semi-trusted                     | Can propose changes designed to weaken tests/gates, exploit CI triggers, or inject instructions into agent context.                                                                                |
| Coding worker running target code (verification command or future worker) | Untrusted execution zone                      | Must be assumed compromisable by the repository it runs, or manipulable through prompt injection. Treat its outputs, exit codes and self-reports as claims to verify, never as proof.              |
| Proofrail control plane                                                   | Trusted code, credential-bearing (future)     | Coordinates workflows, stores state, calls external services and holds credentials. Bugs, retries, crashes or prompt-injected model outputs must not bypass invariants or leak secrets to workers. |
| External services (GitHub, SonarQube/Vortex, model providers, Future AGI) | Third parties requiring least privilege       | Availability, correctness and vendor security are not fully controllable. Credentials, API limits, billing modes and responses must be treated carefully and failures handled fail-closed.         |
| AI development assistant (Claude Code / OpenCode sessions and subagents)  | Semi-trusted tooling, not a security boundary | Can read code, suggest edits and run approved commands. Repository prompts/rules are context, not enforcement; settings, hooks, review and human oversight limit actions.                          |
| Human maintainer / reviewer                                               | Trusted final authority                       | Approves and merges changes, manages credentials and subscriptions. Susceptible to phishing, fatigue and misleading evidence; UI/PR evidence should be clear and reproducible.                     |
| Compromised dependency, action or plugin                                  | Supply-chain adversary                        | Can execute during install, CI or hooks. Mitigated partially by exact pins, lockfiles, SHA-pinned actions, review and Dependabot, but not eliminated.                                              |

### Trust boundary summary

1. **Developer tooling → repository/CI:** Claude Code reads project context but operates on a workstation with valuable credentials. Project settings limit file-tool reads/writes, deny `.env*`, keep bypass mode disabled, require prompts for push/merge and constrain hooks. This reduces accidental exposure; it is not a sandbox for a malicious repository or a compromised developer account.
2. **Human → repository:** Commits and PRs are reviewed before merge. Automation may prepare evidence or local draft bundles, never approve or merge them.
3. **Control plane → sandbox:** Verification commands receive a snapshot workspace and minimal task inputs, a sanitized environment with no inherited secrets, required confinement, no network, and bounded resources. Missing confinement fails closed.
4. **Sandbox → independent verification:** Integrity analysis consumes trusted baseline metadata and candidate snapshot metadata; verification runs outside the candidate repository and output is treated as untrusted data (capped, sanitized, redacted).
5. **Control plane → external services:** No external service credentials/clients exist in this slice. Future integrations must keep credentials in the control plane, scoped minimally, with idempotent constrained writes (draft PRs only) and fail-closed behavior.
6. **Evidence → human:** Evidence is bound to baseline/candidate digests and persisted in an owner-only local store; artifacts are digest-verified on download. Humans remain the merge authority; draft bundles are local only.

## Threats and invariant mapping

| ID  | Threat                                                                                                                                                          | Invariants                | Summary of required mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Test weakening, deletion, skipping, assertion loosening, test-config/mocking manipulation or baseline substitution                                              | I1, I3, I8                | Trusted baseline captured outside candidate write authority, deterministic comparison/rules, protected test-directory/test-pattern files, all package scripts/embedded config, build/test manifests, protected config/CI/gate/fixture policy, independent verification, fail-closed missing/corrupt baseline, human approval for findings. **Implemented locally.**                                                                                                    |
| T2  | Quality-gate bypass or weakening: editing gate/profile/exclusions/thresholds, stale analysis, forged gate claims, privileged tokens                             | I2, I3, I8                | Protected gate configuration diffs flagged, including newly added gate/CI configs requiring review; independent gate analysis (SonarQube/Vortex) is not implemented and must be added fail-closed in its slice. **Partial locally (gate config changes detected); external gate integration not implemented.**                                                                                                                                                         |
| T3  | Unverified repair or self-attestation: worker claims success, exit 0 treated as truth, hallucinated commands, tests edited to pass                              | I1, I3, I8                | Deterministic integrity analysis plus independently orchestrated verification request/output capture/evidence; exit 0 alone is insufficient when findings require review. Autonomous worker integration remains future. **Implemented for local candidate verification.**                                                                                                                                                                                              |
| T4  | Crash/retry duplication, lost or reordered effects, stale worker takeover, overwritten run state                                                                | I4, I8                    | SQLite durable store, atomic claims, lease tokens/fencing on writes, heartbeat, cancellation, PID-liveness/expiry recovery fenced on the observed owner/token/expiry snapshot, graceful release honoring cancellation, idempotent outbox with expected-expiry reclaim + digest-verified atomic artifacts, append-only decisions/evidence. **Implemented locally.**                                                                                                     |
| T5  | Untrusted repository code escapes or subverts isolation; malicious install/test scripts, network egress, symlinks, resource abuse, best-effort sandbox fallback | I5, I6, I7                | Required sandbox backend (macOS `sandbox-exec` / Linux `bwrap`), fail closed when unavailable, sanitized env, network denial, workspace write confinement, home/sensitive-path read denial, timeout/process-group kill plus forced settlement for detached descendants, output caps, symlink-parent snapshot rejection. No autonomous worker yet. **Implemented for verification commands; Linux bwrap path structurally tested but not executed on this macOS host.** |
| T6  | Secret exposure via committed files, logs, errors, env inheritance, artifacts, prompts, Claude config or CI tokens                                              | I6, I7                    | Gitignore/deny rules, value-free config errors, sanitized worker env, symmetric local private-file exclusions (`.env*`, `.npmrc`, `.pgpass`, `.ssh`, `.gnupg`, `.docker`, etc.) from baseline/snapshot/patch, expanded output redaction, owner-only store permissions (existing insecure dirs refused), no credentials in project config/tests. **Implemented locally.**                                                                                               |
| T7  | Unauthorized or automated merge/approval, self-approving automation, force-push, protected-branch bypass, weakening agent permission boundaries                 | I7, I1, I2                | No GitHub remote automation exists; local approval is append-only, requires verification passed and a note when approving any finding (rejection does not require one); promotion requires approval; bundles state never-merge; Claude settings remain conservative; CI read-only. **Implemented locally; remote branch protection is human setup.**                                                                                                                   |
| T8  | Evidence forgery, stale or mismatched runs, mutable logs, hand-written success claims, missing provenance                                                       | I8, I3                    | Evidence bound to baseline/candidate/report digests with stored payload digests, append-only tables, working-tree promotion re-scans candidate digest before/after artifact generation, artifacts digest checked on read; verification output stored in bounded columns; UI derives summaries from structured evidence. **Implemented locally; SQLite is not cryptographically tamper-evident against host root.**                                                     |
| T9  | Prompt injection or social engineering through repo files, CI logs, tests, issues or PR text                                                                    | I3, I5, I6, I7            | Untrusted content treated as data; no model/agent calls in this slice; deterministic policy outside model; no secrets in sandbox; no auto-merge. Future worker must enforce bounded tools/budgets. **No model execution in current slice.**                                                                                                                                                                                                                            |
| T10 | Cost exhaustion, silent metered API use, resource abuse, purchasing paid plans, cryptomining via untrusted code                                                 | Budget constraint, I4, I5 | $0 budget, no external services/API keys, no paid resources; verification timeout and output bounds; no network in sandbox. No silent metered routes exist. **Implemented locally.**                                                                                                                                                                                                                                                                                   |

### Key attack paths in more detail

**T1 — Test weakening (implemented controls).** Baselines capture file SHA-256 digests and parsed
test titles/assertions/skip-focus counts from a git tree, excluding local private files. Code files
under test directories and test-pattern files are protected; candidate analysis deterministically
flags deleted/modified test files, removed cases, added skip/focus/conditional directives, decreased
assertion counts, changed test configs, all package scripts/embedded runner/execution config,
build/test manifests, CI workflows, quality-gate configs and fixtures. Any existing test modification
or approval-requiring finding routes the run to `needs_review`; approving any finding requires a
reviewer note recorded as evidence (rejection does not). Missing or corrupt baseline data fails
closed. Rule limitations: parsers are deterministic heuristics; existing test modifications always
require human review.

**T2 — Quality-gate weakening (partial).** SonarQube/Vortex does not exist in this slice. Protected
quality-gate configuration files (Sonar properties, coverage config, lint/format configs) are
baseline-protected and changed/deleted copies produce critical findings; newly added quality-gate
and CI configurations also require human review. Future SonarQube integration must keep gate
definitions protected, run fresh analysis on the candidate commit, fetch results via the control
plane and fail closed on missing data/auth errors.

**T4 — Recovery and duplicate effects (implemented locally).** Runs are claimed atomically in
SQLite with incrementing lease tokens; every progress/finish write is fenced on
`(owner, token)` so superseded workers cannot commit. Heartbeats renew leases; startup/tick recovery
reclaims expired leases or dead owner PIDs without stealing runs owned by a live local process, and
requeues only when the observed owner/token/expiry snapshot still matches. Graceful release honors a
pending cancellation request. Run steps and evidence are cleared on requeue to prevent duplicates.
Promotion creates a unique `draft-bundle:<runId>` outbox row and claims it with a renewable owner
lease; artifact files are written to temp files and atomically renamed; artifact rows/outbox/evidence/
`promoted_at` commit in one fenced transaction. Repeated or concurrent promotions return the recorded
artifacts without duplicating evidence; stale-owner reclaim is conditional on the observed lease
expiry, and batch startup recovery does not block on concurrently claimed rows. External side effects
(GitHub writes) remain future work and must use the same idempotency rules.

**T5/T6 — Untrusted code, isolation and secrets (implemented locally).** Working-tree snapshots copy
only the git file list plus root `node_modules` into a fresh temp workspace; `.git`, store state, and
common private/credential paths (`.env*` except examples, `.envrc`, `.npmrc`, `.netrc`, `.pgpass`,
`.ssh`, `.aws`, `.kube`, `.gnupg`, `.docker`, `.direnv`, `.omega`, `.proofrail`, local Claude
settings) are excluded. Paths whose parent directory is a symlink are rejected as unsafe so
snapshotting/hashing cannot follow a hostile working-tree link outside the repository. Git-ref
snapshots materialize blobs directly without shelling into the repo. Execution requires
`sandbox-exec` (macOS: deny network, writes outside run dir, reads of host home/sensitive dirs) or
`bwrap` (Linux: new namespaces, minimal read-only root, private network, cleared env); otherwise the
run fails with `SANDBOX_UNAVAILABLE`. Output is capped and redacted for Bearer/Basic auth, GitHub/AWS/
OpenAI-style keys, JWTs, PEM private keys, URL credentials, and secret-named assignments. Timeouts/
abort kill the process group and force-settle promptly if a detached descendant keeps stdio pipes
open. **Limits:** macOS `sandbox-exec` is host-kernel confinement but deprecated; the profile denies
home and temp directory trees while allowing only ancestor path traversal and the run directory
(tested by denied home/other-temp/network/outside-write checks). Linux `bwrap` arguments are
structurally unit-tested on this macOS host and must be verified on a Linux host before relying on
them. A detached descendant that creates a new session on macOS may outlive the command until it
exits (Linux `bwrap` uses a PID namespace). `node_modules` is copied from the host and may contain
local state. There is no autonomous model worker yet.

**T7 — Approval bypass (implemented locally).** No remote writes exist. Local run decisions are
only accepted for `passed`/`needs_review` runs with `verification_status='passed'`; approving any
integrity finding requires a non-empty note, while rejection does not; decisions are append-only (no
reversal); promotion requires `approved` status. Draft bundles explicitly state no approval/merge;
Proofrail has no merge capability. Repository branch protection/required review remain human setup
when a remote exists.

**T8 — Evidence integrity (implemented locally).** Runs bind baseline manifest, candidate snapshot
and policy versions; findings include rule/evidence payloads and report digest. Evidence payloads
are stored with SHA-256 digests; approvals record candidate/integrity digests; draft artifacts
store sha256/bytes and are re-hashed on download (mismatch returns `ARTIFACT_CORRUPT`). Working-tree
promotions re-scan the candidate manifest digest before and after artifact generation and fail closed
if the working tree changed after verification; patch excludes use the shared private-file
classifier. SQLite WAL and owner-only file permissions protect local data, but a host-level attacker
with write access can still tamper with the store; tamper-evidence beyond digests/serving checks is a
future enhancement.

## Implemented controls in this slice

| Control                                                                                                                                                                                                                | Threat relevance      | Where / verification                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration validated at boundary with Zod; errors name variables/expected shape, never values                                                                                                                       | T6, fail-closed       | `src/config/env.ts`, `src/config/env.test.ts`, CLI integration tests                                                                        |
| Pino structured JSON logs with redaction; CLI logs stderr for pure `--json` stdout                                                                                                                                     | T6, T8                | `src/logging/logger.ts` + tests, `src/cli.ts`                                                                                               |
| Strict CSP (`default-src 'self'`, no inline style/script), nosniff, frame denial, no-referrer, permissions policy; same-origin + `Sec-Fetch-Site` mutation checks; loopback Host/port validation against DNS rebinding | T7, T9, web hardening | `src/server/http.ts`, `src/server/server.ts`, `src/server/server.test.ts`, Playwright console checks                                        |
| Request body cap (64 KB), JSON content-type requirement, strict Zod API schemas, no CORS, loopback default bind                                                                                                        | T6, T7, T10           | `src/server/http.ts`, `src/server/validation.ts`, server tests                                                                              |
| ETag/304 conditional GET, Brotli/gzip compression, in-memory static asset ETags; no external assets/fonts                                                                                                              | web performance, T9   | `src/server/http.ts`, `src/server/static.ts`, browser measurements                                                                          |
| SSE client cap (64), per-client event-id dedupe, buffered-byte cap, heartbeat, replay, cross-process store polling                                                                                                     | availability, T9      | `src/server/server.ts` + server tests                                                                                                       |
| Trusted baseline manifests with SHA-256 file digests, parsed test metadata, private-file exclusions; manifest digest re-verified on load                                                                               | T1, I8                | `src/domain/manifest.ts`, `src/domain/files.ts`, manifest tests                                                                             |
| 19 deterministic integrity rules with stable IDs/severities/approval flags, fail-closed corrupt baseline, findings/evidence/digest; test-directory/package-config/build-manifest protection                            | T1, T2, I1, I3        | `src/domain/policy.ts`, `src/domain/integrity.ts` + tests, CLI/e2e findings flows                                                           |
| Required sandbox confinement with no unsandboxed fallback; sanitized env; network/write/home-read denial; timeout/process-group kill + forced settlement; bounded/redacted output                                      | T5, T6, T10           | `src/verification/sandbox.ts`, `src/verification/runner.ts`, verification tests (real sandbox on macOS; fail-closed path; structural bwrap) |
| Working-tree snapshots copy git file list + root `node_modules` only; private/secret exclusions symmetric across baseline/candidate/scans/patches; symlink-parent paths rejected                                       | T5, T6                | `src/domain/manifest.ts`, `src/workflow/promotion.ts`, processor/manifest tests                                                             |
| SQLite WAL store, schema migrations, owner-only dir/file permissions (existing insecure dirs refused), leases/fencing tokens, heartbeat, cancellation, snapshot-fenced PID/expiry recovery, graceful release/cancel    | T4, T8                | `src/storage/database.ts`, `src/storage/store.ts`, `src/workflow/processor.ts` + tests                                                      |
| Append-only evidence/approvals, note required when approving findings (optional on rejection), promotion only after approval, never auto-merge/approve                                                                 | T7, T8, I7            | `src/storage/store.ts`, server/CLI/e2e tests, draft bundle wording                                                                          |
| Idempotent promotion outbox, expected-expiry lease reclaim, working-tree drift re-check, atomic temp+rename bundles, sha256/bytes artifact records, digest re-verified downloads, path containment checks              | T4, T6, T8            | `src/workflow/promotion.ts`, `src/server/server.ts` + tests                                                                                 |
| Playwright E2E flows (approval/promotion/SSE/offline/error/mobile) + Axe scans light/dark/dialog; Vitest hermetic tests                                                                                                | quality/regression    | `tests/e2e/dashboard.spec.ts`, `src/**/*.test.ts`, `tests/*.test.ts`                                                                        |
| Conservative Claude settings (no bypass, outside-dir blocks, `.env*` denies, push/merge ask), read-only reviewers, deterministic Prettier hook                                                                         | T6, T7, T9            | `.claude/`, `tests/claude-config.test.ts`                                                                                                   |
| CI read-only (`contents: read`), SHA-pinned actions, frozen lockfile, no secrets/privileged triggers, Playwright chromium install + e2e + build smoke                                                                  | T6, T7, supply chain  | `.github/workflows/ci.yml`, `tests/repository-ci.test.ts`                                                                                   |
| $0 spend: no external API keys/providers/paid resources; no silent metered routes                                                                                                                                      | T10                   | Dependencies/config/tests; no network in sandbox/tests                                                                                      |

## Remaining required controls before additional product capabilities ship

These are **not implemented** and must be satisfied before corresponding external capabilities are trusted:

| Capability gate                              | Required controls still needed                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Autonomous repair worker (Tirion/Claude)** | Approved ADR; isolated ephemeral sandbox with verified strict confinement/network denial/credential hiding; `fail-on-ask`-style permissions; bounded requests/time/cost; Claude Pro subscription route through signed-in Claude Code (never silent API-key fallback; detect overage); worker result parsed as claims; candidate changes always independently verified by this control plane; hostile-repo tests.          |
| **Omega durable orchestration**              | Approved ADR resolving docs-vs-npm version drift and orchestration-worker boundary; durable store outside Git with ownership/lease/fencing; idempotent/outbox effects for every remote write; crash-recovery/cancellation tests; no secret leakage to workers. Current local SQLite workflow is not Omega.                                                                                                                |
| **GitHub remote writes / PR automation**     | Least-privilege GitHub App/token without merge/approve rights (control-plane only); draft-only idempotent branch/PR/comment/rerun effects with outbox/dedupe and ambiguous-result detection; commit/diff evidence binding; no force-push/auto-merge/self-approval; remote branch protection/secret scanning/push protection configured by a human; workflow protection for `.github/`, `.claude/`, gate/baseline configs. |
| **SonarQube / Vortex quality gates**         | Protected gate/profile/exclusion/threshold definitions; control-plane-only least-privilege token; fresh analysis on exact candidate commit; independent result retrieval; fail-closed missing auth/analysis/errors; verify existing separate paid entitlement ($0 constraint blocks purchase); no tokens in repo/workers.                                                                                                 |
| **Tirion/worker evidence and spend**         | Explicit auth route per component; caps/overage detection for Claude Pro; reproducible evidence records including tool versions/commit/commands; retention/redaction; kill switch/secret rotation/backup runbooks.                                                                                                                                                                                                        |

## Residual risks and limitations

- **External integrations absent by design:** no Omega/Tirion/GitHub/SonarQube/Vortex code exists;
  draft bundles are local artifacts only and never create remote PRs.
- **Sandbox coverage:** macOS `sandbox-exec` path is exercised by local tests; the Linux `bwrap`
  invocation is constructed/tested only structurally on this macOS host and needs verification on a
  Linux host. Verification runs untrusted repository commands under this confinement; host kernel
  and deprecated `sandbox-exec` behavior are part of the trusted computing base. Resource limits
  cover timeout/output/process-group kill and forced settlement of the control-plane wait, not strict
  CPU/memory/disk quotas; a detached descendant that creates a new session on macOS can outlive the
  command until it exits. Symlink targets outside the workspace are hashed as text (symlinked parent
  directories are rejected) and read denial depends on the sandbox backend's path rules.
- **Snapshot scope:** working-tree snapshots copy the git file list plus root `node_modules` (not
  nested monorepo `node_modules`; ignored local build artifacts are not copied). Git-ref checkouts
  have no installed dependencies. Submodule contents are not materialized/parsed; a gitlink entry is
  recorded in baselines but not materialized in candidate workspaces. Test parsers are deterministic
  heuristics across JS/TS, Python, Go, Rust and JVM patterns; human review is still required for any
  modified existing test file.
- **Store protection:** SQLite/artifacts rely on owner-only filesystem permissions (0700/0600
  best-effort), not encryption or tamper-evident ledgers; an existing store directory that is not
  owner-only is refused rather than chmodded. A host-level attacker with write access can forge
  state, though artifact download verifies stored sha256 digests.
- **Single-host local control plane:** HTTP server binds loopback by default; if bound to a
  non-loopback address there is no authentication/TLS layer or API rate limiting (local trust
  model). SSE supports one writer per event row and polls cross-process writes; multiple processes
  sharing a store are safe for claims/fencing/recovery but are not a clustered deployment.
- **Draft markdown:** draft bundles are local files served as `text/plain`; repository names, test
  titles or other untrusted repository text can appear in `draft-pr.md`, so reviewers should view it
  in a markdown renderer that sanitizes HTML.
- **Browser/performance coverage:** Playwright E2E and Axe scans run in Chromium only; Firefox/WebKit
  behavior and formal load/performance testing are not covered.
- **AI tooling assurance:** Claude Code CLI was not installed in the environment, so live
  permissions, `/proofrail-review` and `claude doctor` were not exercised; contract tests validate
  structure/hook behavior only.
- **Vendor/supply-chain trust:** GitHub, Anthropic/Claude Code, Future AGI, Sonar and Playwright
  browser downloads are third-party dependencies; pins/lockfile/review reduce but do not eliminate
  supply-chain risk. GitHub Actions workflow/Playwright E2E run requires a remote push to execute on
  GitHub's runner (local `pnpm check` + `pnpm test:e2e` pass locally).
- **Review trigger:** update this threat model before adding any external integration, credential,
  network execution path, public endpoint, persistent store change or write-capable automation.
