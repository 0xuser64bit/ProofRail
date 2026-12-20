# Proofrail product brief

## Purpose

Proofrail is an autonomous CI repair and test-integrity system. When a repository's CI fails, an autonomous coding agent can often make the build pass. The hard problem is making a repair that is **trustworthy**: the fix must not weaken, delete, disable or bypass the regression tests that define correct behavior, and it must remain subject to independent verification and human review.

Proofrail exists to let agents investigate failed CI runs, repair application code, and prove that the existing verification was preserved rather than manufactured into success.

## Product outcomes

The local control-plane slice (v0.2.0) delivers outcomes 1, 2, 4 (local verification workflow),
5 and the draft handoff half of 6 without external services. Autonomous code repair (3) and remote
GitHub draft PR creation remain future integration slices.

1. **Trusted test baselines (implemented):** record fingerprints and parsed test/config/CI/gate
   metadata for a git commit before verification, excluding local secrets.
2. **Deterministic test-integrity verification (implemented):** detect weakened, deleted, disabled
   or bypassed regression inputs with 19 versioned rules, independent of any model report.
3. **Autonomous code repair (future):** investigate failed CI and produce a candidate fix in an
   isolated worker environment (Omega/Tirion integration not implemented).
4. **Persistent, recoverable execution (implemented locally):** SQLite-backed durable runs with
   leases, fencing, crash recovery, cancellation and an idempotent outbox for draft bundle effects.
5. **Verifiable engineering outcomes (implemented):** structured, hashed evidence bound to baseline,
   candidate snapshot, integrity report, command output, tool versions and human decisions.
6. **Human-reviewed draft handoffs (implemented locally):** approved runs generate one local draft
   bundle (`draft-pr.md`, `evidence.json`, `candidate.patch`); remote PR creation and merge remain
   human-controlled and future work. Proofrail never merges or approves pull requests.

## How the pieces are intended to fit

This is a responsibility map, not an implementation specification. None of these external integrations exists in the current code; the local control plane replaces only the local verification/evidence/handoff portion for now.

| Component                           | Intended responsibility                                                                                                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Omega** (Future AGI)              | Long-running agent orchestration, delegation, persistence and recovery. Durable runs, checkpoints, leases and journaled side effects are the relevant capabilities.                                    |
| **Tirion** (Sonar)                  | The actual coding worker, using its supported headless execution interface and, where possible, the Claude Pro subscription through local Claude Code.                                                 |
| **SonarQube / Vortex**              | Independent code-quality and security verification. These signals must be independent of the coding worker's own claims.                                                                               |
| **GitHub**                          | Repository state, CI runs, pull requests and execution evidence. Side effects here must be idempotent and draft-only until a human promotes them.                                                      |
| **Claude Pro**                      | Existing subscription used through supported Claude Code authentication wherever possible. Never silently substitute metered Anthropic API billing.                                                    |
| **Proofrail** (future product code) | Owns the domain logic: trusted baselines, deterministic test-integrity verification, verification orchestration, evidence assembly and the policy that keeps repairs inside human approval boundaries. |

Conceptually, a future run starts from a failed CI run and a trusted baseline, executes repair work in an isolated environment with no access to production secrets, independently checks the result (tests, integrity checks, SonarQube/Vortex quality and security gates), records reproducible evidence, and proposes a draft pull request for a human to review.

## Architectural invariants

These invariants are non-negotiable. They apply to every design and pull request. The local control-plane slice enforces them through deterministic integrity checks, sandboxed verification, durable workflow state, append-only evidence/decisions and human-gated promotion; remaining external capabilities require explicit threat-model updates and controls before shipping.

1. **Test integrity is preserved.** Existing trusted regression tests must not be silently weakened, deleted or disabled. Weakening verification to make a build pass destroys the signal the product depends on. Exceptions require explicit, visible policy and human approval.
2. **Quality gates are never gamed.** SonarQube quality gates must never be bypassed or weakened to manufacture success. Gate configuration, exclusions and thresholds are protected verification inputs, not things a repair agent may edit to turn red into green.
3. **Repairs are independently verified.** Tirion changes must be independently verified. The worker's own report is not evidence that its diff is correct or that verification still tests the original requirements.
4. **Execution is recoverable and side effects are idempotent.** Omega workflows must be recoverable, and external side effects (GitHub comments, branch pushes, PR creation, check reruns, etc.) must be idempotent. Crash recovery is at least once; without idempotency keys or an outbox, retries can duplicate or corrupt outcomes.
5. **Untrusted code is isolated.** Untrusted repository code must execute in an appropriately isolated environment. Target repositories can contain malicious build scripts, test runners, dependencies and prompts; they must not run with host credentials or unrestricted network access.
6. **Secrets stay out of reach.** Secrets must never be exposed to repository-executing workers or committed. Workers should receive the minimum ephemeral capability needed, never long-lived tokens from the control plane, and logs/artifacts must not leak credentials.
7. **Humans approve changes.** Pull requests remain subject to human approval. No automatic merging. Proofrail may prepare evidence and draft PRs, but merge authority belongs to a person. Repository automation must not create self-approving merges.
8. **Claims need evidence.** Important engineering claims must have reproducible evidence: what was run, at which commit, with which tool versions, with what outcome, and where the artifacts live. Unverifiable summaries are not gate results.

The [threat model](../security/threat-model.md) explains the threats behind these invariants and distinguishes implemented local controls from controls still required before external product capabilities ship. Product capabilities cannot ship on the strength of documentation alone.

## Cost and authentication constraints

- **Budget:** the project keeps additional expenditure at **$0**. Do not purchase API access, subscriptions, hosting or SonarQube Cloud plans.
- **Claude subscription vs API billing:** the project already has a Claude Pro subscription. Claude Code supports that subscription through its normal sign-in. Future coding-worker execution should use the supported subscription route (for example Tirion's Claude plan provider profile backed by a locally signed-in Claude Code). Metered Anthropic API access (`ANTHROPIC_API_KEY`) is a separate paid product. Omega's own `anthropic:` model routes use that API key and must not be enabled silently as a "convenience".
- **Omega authentication:** Omega does not accept a Claude plan token for its own model calls. Its supported Claude-subscription route runs the local Claude Code binary for a code-worker task. The orchestration model route for Proofrail is therefore an open decision for the product slice; it must be chosen explicitly with cost and auth evidence, not assumed.
- **SonarQube/Vortex:** Vortex requires a separate SonarQube Cloud Enterprise or annual Team subscription. No SonarQube project, token, subscription or MCP configuration exists in this slice.
- **External services:** no GitHub remote operations, webhooks, PR automation, SonarQube API calls or model calls are made by the current product slice.

## Implemented slice and explicit non-goals

**Implemented local control plane (v0.2.0):**

- Strict TypeScript CLI (`serve`, `doctor`, `repo`, `baseline capture`, `verify`, `runs`, `review`,
  `promote`) with fail-safe configuration validation and structured logging.
- Local HTTP JSON API, SSE live updates (with replay/reconnect and cross-process polling), ETag
  caching, compression, security headers, strict validation and accessible web dashboard.
- Trusted baseline manifests (SHA-256 file digests + parsed test/package metadata) and deterministic
  test-integrity rules for tests, test/config files, CI workflows, quality gates, fixtures and
  manifests.
- Independent sandboxed verification runner (macOS `sandbox-exec` or Linux `bwrap`; fail closed when
  unavailable) with sanitized env, no network, write confinement, timeouts, output caps and
  redaction.
- SQLite durable workflow: leases/fencing, heartbeat, cancellation, graceful release, crash
  recovery, append-only evidence/approval records, idempotent draft bundle outbox and
  digest-verified artifact serving.
- Human approval boundary: clean runs require approval for promotion; approving any run with
  integrity findings requires an explicit reviewer note (rejection does not); drafts are local files
  only and never merged or approved automatically.

**Explicitly not implemented (no placeholders without a dedicated slice, ADR and threat-model update):**

- Omega agent workflows/model providers, Tirion/Claude worker execution or subscription billing
  integration.
- GitHub monitoring, webhooks, remote repository API clients, branch pushes or PR creation.
- SonarQube/Vortex API/MCP integration, quality-gate automation, credentials or projects.
- Paid/cloud resources; additional spend remains $0.

## Success criteria

The current slice is done when a fresh clone can be installed, the dashboard/CLI work locally, `pnpm check` and `pnpm test:e2e` pass, configuration fails safely and clearly, no credentials are committed, verification runs fail closed without confinement, evidence/approval boundaries are enforced and documented, CI verifies the project, and the final working tree is clean.

Product success for later slices is measured by trustworthy autonomous repairs that preserve
verification, produce reproducible evidence, respect human approval and remain within the
subscription/zero-silent-spend constraints. Those measurements cannot be claimed until those
external integrations exist.
