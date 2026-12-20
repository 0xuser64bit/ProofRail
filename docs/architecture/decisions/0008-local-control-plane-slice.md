# ADR-0008: Local control-plane slice with SQLite, sandboxed verification and a web ledger

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

ADR-0006 deferred external integrations (Omega, Tirion, GitHub, SonarQube/Vortex) because their
auth, entitlement and trust boundaries were unresolved. The repository only contained a run-once
shell. The product needed a real, self-contained slice that demonstrates and enforces the core
invariants without paid services, credentials or external APIs:

- trusted baselines, deterministic test-integrity rules and human approval boundaries;
- independent verification of untrusted repository commands with fail-closed confinement;
- recoverable/idempotent local workflow state and reproducible evidence;
- a usable CLI, API and browser UI testable with hermetic and browser tests.

## Decision

1. **Persistence:** use Node 26 built-in `node:sqlite` (no new runtime dependency) in an
   owner-only local store directory (`PROOFRAIL_STORE_DIR`, default `.proofrail`). Schema v1 stores
   repositories, baseline manifests/files, runs/steps, append-only evidence/approvals, outbox,
   artifacts and SSE events in WAL mode with prepared statements and transactions.
2. **Workflow:** implement a local durable run processor (not Omega) with atomic claims, lease
   tokens/fencing on every write, heartbeat renewal, cancellation, graceful release and
   crash recovery that only reclaims expired leases or dead/unparseable owner PIDs. Promotion uses a
   unique-key outbox and atomic file writes to make draft bundle generation idempotent.
3. **Test integrity:** capture immutable baseline manifests from git trees (SHA-256 digests plus
   parsed test titles/assertion/skip/focus metadata and package scripts) and apply 19 versioned
   deterministic rules. Any existing test modification or protected config/CI/gate/fixture change
   requires explicit human approval; approval for integrity findings requires a reviewer note.
4. **Independent verification:** snapshot candidate files into a fresh temp workspace (working-tree
   file list + root `node_modules`, excluding `.git` and private/credential paths; git refs
   materialized directly from blobs). Execute the verification command only through required
   sandbox confinement: macOS `sandbox-exec` (network/write/home-read denial) or Linux `bwrap`
   (namespaces/minimal root/private network). Fail closed with `SANDBOX_UNAVAILABLE` when no backend
   exists; sanitized env, timeout/process-group kill, 32 KB output caps and redaction.
5. **Local HTTP/UI:** implement a native `node:http` server (no web framework) with strict Zod
   validation, same-origin checks, 64 KB body cap, security headers/ CSP, ETag/304 + Brotli/gzip,
   SSE with replay/caps/cross-process store polling, digest-verified artifact serving, and a
   framework-free accessible dashboard (`src/ui/`) tested with Playwright + Axe.
6. **Evidence/handoffs:** local draft bundles (`draft-pr.md`, `evidence.json`, `candidate.patch`)
   only. No automatic approval, merge or remote PR creation. External integrations remain deferred
   under ADR-0006.
7. **Dependencies:** add only dev-time `@playwright/test` + `@axe-core/playwright` for browser
   regression/accessibility tests; runtime dependencies remain `pino` and `zod`.

## Consequences

- **Positive:** real enforceable slice of invariants with zero paid spend/credentials; hermetic
  Vitest coverage (including real sandbox on macOS and fail-closed path) plus browser E2E and Axe;
  durable/fenced/idempotent local workflow; deterministic evidence and human approval; fast local UI
  with small compressed assets and no frontend framework/build toolchain.
- **Trade-offs / follow-ups:** local store is single-host and permission-protected rather than
  encrypted/tamper-evident; Linux `bwrap` needs verification on a Linux host; working-tree snapshot
  copies root `node_modules` only; submodules are not materialized; custom stores inside target
  repositories must be gitignored; external worker/orchestration/GitHub/SonarQube slices still
  require their ADRs and threat-model gates from `docs/security/threat-model.md`.
- **Supersedes:** nothing. ADR-0006's deferral of external integrations remains in effect.

## References

- ADR-0006, `docs/product/brief.md`, `docs/architecture/overview.md`, `docs/security/threat-model.md`
- Node `node:sqlite`, macOS `sandbox-exec`, bubblewrap (`bwrap`) documentation
- Playwright and axe-core Playwright documentation
