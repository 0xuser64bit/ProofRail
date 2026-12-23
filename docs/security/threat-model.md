# Proofrail threat model

- **Status:** Current for v0.2.0, including the Night Shift integration
- **Last reviewed:** 2026-12-23
- **Scope:** Local CLI/API/UI, SQLite ledger, integrity engine, sandboxed verifier, Omega workflow,
  supervised Tirion worker, SonarQube client and candidate gate, report webhook, local artifacts, and CI

> Documentation and prompts are not security boundaries. Worker output, agent verdicts, model-written
> reports, and Omega workflow success are claims; Proofrail's deterministic analysis, independent
> sandboxed verification, and explicit human decisions are the controls.

## Security objectives

| ID  | Invariant                | Objective                                                                                   |
| --- | ------------------------ | ------------------------------------------------------------------------------------------- |
| I1  | Test integrity           | Trusted regression tests cannot be silently weakened, deleted, skipped, or disabled.        |
| I2  | Quality gates            | SonarQube gates cannot be bypassed or weakened to manufacture success.                      |
| I3  | Independent verification | Candidate changes are verified independently of worker self-reports.                        |
| I4  | Recoverable execution    | Workflows recover safely; external effects are idempotent or explicitly at-least-once.      |
| I5  | Untrusted-code isolation | Repository commands execute only in required confinement; missing confinement fails closed. |
| I6  | Secret isolation         | Credentials are not committed or exposed to repository-executing verification commands.     |
| I7  | Human authority          | Automation never approves or merges its own changes.                                        |
| I8  | Reproducible evidence    | Claims are bound to commands, versions, exact inputs, timestamps, and artifacts.            |

## Assets and actors

**Assets:** target source/history/CI; trusted baselines and verification inputs; SonarQube gate
configuration and results; model/Tirion/SonarQube credentials; workstation compute/network; evidence,
logs, and artifacts; human merge authority; authorized model/service budget.

| Actor or input                                    | Trust posture                                                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Repository code, tests, configs, issue text, logs | Untrusted; may contain malicious commands, symlinks, resource abuse, secrets, or prompt injection. |
| SonarQube/model/Tirion responses                  | Third-party data requiring validation, bounds, least privilege, and failure handling.              |
| Tirion worker                                     | Constrained coding process; its edits and success response still require independent verification. |
| Omega agents                                      | Untrusted planners/writers with no tools and no approval/promotion authority.                      |
| Proofrail control plane                           | Trusted coordinator and credential boundary; bugs must fail closed.                                |
| Human maintainer                                  | Final review and merge authority.                                                                  |
| Dependencies/actions/plugins                      | Supply-chain risk reduced by exact pins, lockfile, SHA-pinned actions, and review.                 |

## Trust boundaries and implemented controls

### 1. Baseline and candidate integrity

- Immutable baseline manifests use SHA-256 file digests and parsed test/package metadata.
- Nineteen deterministic rules cover test deletion/modification, removed cases, skip/focus directives,
  reduced assertions, protected configs, fixtures, CI, quality gates, package scripts, and manifests.
- Existing test modifications and approval-requiring findings need human review. Approving any finding
  requires a reviewer note; rejection does not.
- Missing/corrupt baselines, unsafe paths, symlinked parents, invalid refs, and working-tree drift fail
  closed. Persisted enums are validated rather than coerced.
- Private files are excluded symmetrically from baselines, snapshots, and patches.

### 2. Independent verification

- Candidate files are copied/materialized into a fresh workspace before analysis/execution.
- macOS `sandbox-exec` and Linux `bwrap` provide required confinement. There is no unsandboxed fallback.
- Verification receives a rebuilt environment, no inherited credentials, no network, confined writes,
  timeout/process-group termination, bounded/redacted output, and tool-version evidence.
- Run claims use leases, owner/token fencing, heartbeats, cancellation, and snapshot-fenced recovery.
  Abandoned own leases are released after heartbeat failure; startup recovery failures do not latch the
  processor into a half-started state.
- Terminal steps reflect actual execution; a run that never started `finalize` does not invent a
  completed finalization record.

### 3. Omega orchestration and crash recovery

- The graph is input → SonarQube snapshot → triage agent → validated work order → Tirion → Proofrail →
  report agent. Agents have `tools: []`.
- Every full checkpoint is synchronously written with atomic replacement. A stable shift id links fresh
  Omega run ids across resumes. Original input is persisted and reloaded.
- A file tool journal shares the logical shift id. Completed supersteps are not replayed.
- The real crash test kills a child during repair and proves fetch/triage/report run once, verification
  once, and the interrupted repair twice.
- **At-least-once limit:** an in-flight step or an effect completed just before a crash can repeat.
  Checkpoints prove process recovery, not exactly-once external effects or power-loss durability.
- The watcher runs one shift at a time and records heartbeats/failures. It does not provide multi-host
  leases, resource quotas, or a process supervisor.

### 4. Tirion worker

- Omega supervises a persisted CLI session with a minimal, non-inherited environment. The outer
  Omega shell confinement is disabled for the Tirion process because macOS Seatbelt blocks Claude
  Code's keychain lookup; Tirion's own `--shell-sandbox required` remains mandatory for every
  repository command, and Proofrail still independently sandboxes verification.
- Verified flags include headless stdin input, `result-json`, Workspace access, `fail-on-ask`, required
  shell sandbox, no subagents, bounded model requests, and wall timeout.
- The work order permits only a small source change and forbids test/gate/CI/dependency edits, commits,
  pushes, PRs, merges, installs, and secret access. Proofrail still checks the resulting candidate.
- Worker JSON is validated; malformed output and nonzero/timeout outcomes are not success.
- **Isolation limit:** local shell confinement is not container-grade read isolation. Use only authorized
  repositories and a dedicated least-privilege Tirion profile. Proofrail's separate verification command
  retains the stronger no-network/sanitized-environment boundary.

### 5. SonarQube

- The control plane reads `api/issues/search` and `api/qualitygates/project_status` with bounded,
  schema-validated responses and optional Basic-token authentication.
- Remote endpoints require HTTPS except loopback development. Tokens are never written to `.env.example`,
  worker environments, logs, or validation errors.
- Protected, unsafe, and non-source paths are excluded before and after model selection. Issue text is
  treated as data, not instructions.
- Gate configuration changes remain protected integrity findings. Proofrail never changes a gate; its only
  write to SonarQube is submitting a candidate analysis.
- The candidate gate commits the exact change in a throwaway clone, analyses that commit, and records the
  commit and tree with the verdict. A missing token, scanner failure or unclear result is held, never
  cleared. The verdict is computed in code; a model cannot clear a change.
- **Scanner limit:** the scanner needs the network and `SONAR_TOKEN`, so it runs outside the verification
  sandbox with an allowlisted environment, a timeout, and the token redacted from its output. It runs in a
  clone of the candidate, so use it only on repositories you are authorized to analyse.
- **Evidence limit:** `run` and `watch` read only the current project gate, which is not an analysis of the
  uncommitted candidate.

### 6. Evidence and human handoff

- Runs bind baseline, candidate, integrity, verification, and tool-version evidence. Per-attempt evidence
  is hashed; requeue replaces transient attempt evidence. Human decisions are append-only.
- Promotion requires passed verification and explicit approval. The outbox uses unique idempotency keys,
  fenced leases, atomic file writes, and digest-verified artifact records/downloads.
- Lost promotion leases stop completion; stale owners cannot claim another worker's applied result.
- Draft bundles are local only. Working-tree drift is checked before/after generation, but live-tree diff
  generation is not an atomic filesystem snapshot. Retained immutable-snapshot promotion remains future
  hardening.
- Night Shift reports use actual step outputs. Dashboard copy reports identify current/all-time scope,
  recent-run limits, and stale SSE state rather than inventing overnight totals.
- `report --send` posts the report to one configured HTTPS webhook with mentions disabled. The webhook URL is
  a secret.

### 7. Local HTTP/UI and CI

- Loopback bind by default, Host/DNS-rebinding checks, same-origin mutations, strict Zod input, 64 KB body
  cap, strict CSP, security headers, ETag/compression, bounded SSE clients/buffers/replay.
- UI uses no inline scripts/styles or external assets. Playwright covers real flows, clipboard contents,
  offline/reconnect, mobile, and Axe light/dark/dialog scans.
- CI uses read-only contents permission, frozen dependencies, full-SHA action pins, and no privileged
  triggers. Only the SonarQube workflow has a secret, and only its scan step receives it. Dependabot
  has no auto-approval or auto-merge.

## Remaining controls for future capabilities

| Capability                    | Required before shipping                                                                                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub remote writes / PRs    | Least-privilege control-plane credential without merge rights; draft-only idempotent outbox per effect; ambiguous-result reconciliation; exact commit/diff binding; no force-push/self-approval/auto-merge. |
| Stronger unattended isolation | Container/VM read isolation, dedicated credentials, CPU/memory/disk/process quotas, host sleep/process supervision, crash-loop backoff, and hostile-repository tests.                                       |
| Immutable artifact promotion  | Generate patches from the retained verified snapshot or immutable ref; explicit completeness status for unavailable/truncated patches.                                                                      |

## Residual risks

- Linux `bwrap` is structurally tested on the development macOS host but still needs execution/denial
  tests on Linux. macOS `sandbox-exec` is deprecated; detached descendants creating a new session can
  outlive the command. Strict CPU/memory/disk quotas are absent.
- Working-tree snapshots copy root `node_modules` only; git-ref candidates lack installed dependencies;
  submodules are not materialized. Test parsers are deterministic heuristics.
- SQLite and artifacts use owner-only permissions, not encryption or host-root tamper evidence. Event
  history is bounded SSE replay infrastructure, not a permanent audit log.
- Non-loopback HTTP has no authentication/TLS/rate limiting and is unsupported for untrusted networks.
- Browser tests are Chromium-only; no formal load test or multi-host recovery guarantee exists.
- Live model usage can cost money only when the owner explicitly configures a billed provider. There is
  no silent paid-provider fallback. Provider availability, cost caps, and host sleep remain operational
  responsibilities for a real six-hour run.
- Demo logs are not live evidence. Genuine logs must be reviewed for private operational context before
  publication and must never be edited, synthesized, or backdated.
