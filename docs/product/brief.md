# Proofrail product brief

## Purpose

Proofrail is an autonomous CI repair and test-integrity system. When a repository's CI fails, an autonomous coding agent can often make the build pass. The hard problem is making a repair that is **trustworthy**: the fix must not weaken, delete, disable or bypass the regression tests that define correct behavior, and it must remain subject to independent verification and human review.

Proofrail exists to let agents investigate failed CI runs, repair application code, and prove that the existing verification was preserved rather than manufactured into success.

## Product outcomes (eventual)

These are product requirements, not features implemented in the foundation:

1. Trusted test baselines: record what the tests and verification inputs were before repair.
2. Deterministic test-integrity verification: detect weakened, deleted, disabled or bypassed regression tests without relying only on a model's self-report.
3. Autonomous code repair: investigate failed CI and produce a candidate fix in an isolated environment.
4. Persistent, recoverable execution: long-running work survives crashes, retries and hand-offs without duplicating harmful side effects.
5. Verifiable engineering outcomes: every material claim (tests passed, gate passed, fix applied) is backed by reproducible evidence.
6. Human-reviewed draft pull requests: results reach maintainers as draft PRs for approval; Proofrail never merges automatically.

## How the pieces are intended to fit

This is a responsibility map, not an implementation specification. None of these integrations exists in the foundation code.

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

These invariants are non-negotiable. They apply to every future design and pull request; the foundation cannot enforce them in non-existent product code, so it documents them, tests the repository safeguards that do exist, and requires explicit threat-model updates when capabilities are added.

1. **Test integrity is preserved.** Existing trusted regression tests must not be silently weakened, deleted or disabled. Weakening verification to make a build pass destroys the signal the product depends on. Exceptions require explicit, visible policy and human approval.
2. **Quality gates are never gamed.** SonarQube quality gates must never be bypassed or weakened to manufacture success. Gate configuration, exclusions and thresholds are protected verification inputs, not things a repair agent may edit to turn red into green.
3. **Repairs are independently verified.** Tirion changes must be independently verified. The worker's own report is not evidence that its diff is correct or that verification still tests the original requirements.
4. **Execution is recoverable and side effects are idempotent.** Omega workflows must be recoverable, and external side effects (GitHub comments, branch pushes, PR creation, check reruns, etc.) must be idempotent. Crash recovery is at least once; without idempotency keys or an outbox, retries can duplicate or corrupt outcomes.
5. **Untrusted code is isolated.** Untrusted repository code must execute in an appropriately isolated environment. Target repositories can contain malicious build scripts, test runners, dependencies and prompts; they must not run with host credentials or unrestricted network access.
6. **Secrets stay out of reach.** Secrets must never be exposed to repository-executing workers or committed. Workers should receive the minimum ephemeral capability needed, never long-lived tokens from the control plane, and logs/artifacts must not leak credentials.
7. **Humans approve changes.** Pull requests remain subject to human approval. No automatic merging. Proofrail may prepare evidence and draft PRs, but merge authority belongs to a person. Repository automation must not create self-approving merges.
8. **Claims need evidence.** Important engineering claims must have reproducible evidence: what was run, at which commit, with which tool versions, with what outcome, and where the artifacts live. Unverifiable summaries are not gate results.

The [threat model](../security/threat-model.md) explains the threats behind these invariants and distinguishes foundation safeguards from controls still required before product capabilities ship. Product capabilities cannot ship on the strength of documentation alone.

## Cost and authentication constraints

- **Budget:** the foundation and the Night Shift competition work keep additional expenditure at **$0**. Do not purchase API access, subscriptions, hosting or SonarQube Cloud plans.
- **Claude subscription vs API billing:** the project already has a Claude Pro subscription. Claude Code supports that subscription through its normal sign-in. Future coding-worker execution should use the supported subscription route (for example Tirion's Claude plan provider profile backed by a locally signed-in Claude Code). Metered Anthropic API access (`ANTHROPIC_API_KEY`) is a separate paid product. Omega's own `anthropic:` model routes use that API key and must not be enabled silently as a "convenience".
- **Omega authentication:** Omega does not accept a Claude plan token for its own model calls. Its supported Claude-subscription route runs the local Claude Code binary for a code-worker task. The orchestration model route for Proofrail is therefore an open decision for the product slice; it must be chosen explicitly with cost and auth evidence, not assumed.
- **SonarQube/Vortex:** Vortex requires a separate SonarQube Cloud Enterprise or annual Team subscription. No SonarQube project, token, subscription or MCP configuration is created in the foundation.
- **External services:** no GitHub remote operations, webhooks, PR automation, SonarQube API calls or model calls are made by the foundation shell.

## Foundation scope and explicit non-goals

The foundation stage establishes the engineering environment, not the product. It includes:

- A minimal run-once TypeScript application shell with strict tooling, configuration validation, structured logging, unit and integration test foundations, formatting/linting, type checking and a reliable build.
- Versioned AI-native repository context: concise root guidance, path-specific rules, a repeatable review skill, read-only specialist reviewers, conservative Claude Code settings and a deterministic formatting hook.
- Documented product context, architecture, decisions (ADRs), research findings, threat model, developer workflow and AI context map.
- Automated verification in GitHub Actions with least-privilege permissions, SHA-pinned actions and dependency update configuration.

Explicitly **not** in scope for the foundation: Omega agent workflows, GitHub monitoring or webhook processing, test-integrity detection algorithms, Tirion repair execution or adapter code, SonarQube API integration, pull-request automation, a product dashboard, business logic, placeholder interfaces for those features, or any paid/cloud resource. Do not create speculative directories or abstractions for product capabilities that do not exist yet.

## Success criteria

The foundation is done when a fresh clone can be installed and understood from the README, all development commands work locally, CI verifies the project, configuration fails safely and clearly, no credentials are committed, the architecture and security invariants are documented, Claude Code has useful and maintainable project context, all changes arrive through small verified commits, and the final working tree is clean.

Product success is measured in later stages by trustworthy repairs that preserve verification, produce reproducible evidence, respect human approval and remain within the subscription/zero-silent-spend constraints. Those measurements cannot be claimed until those features exist.
