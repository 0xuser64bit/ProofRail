# Architecture decision records

Architecture decision records (ADRs) capture consequential choices, their context and consequences so future contributors and coding agents do not have to rediscover them from conversation history.

## Format

Each ADR is a Markdown file named `NNNN-kebab-case-title.md` and uses this structure:

- **Status:** Proposed, Accepted, Superseded by ADR-XXXX, or Deprecated.
- **Date:** ISO date (`YYYY-MM-DD`) when the decision was accepted.
- **Context:** the forces, constraints and evidence that require a decision.
- **Decision:** what was chosen, stated precisely enough to implement and review.
- **Consequences:** positive outcomes, trade-offs, follow-up work and risks.
- **References:** official documentation, prototypes or related documents.

Rules:

- Record decisions when they affect architecture, security, persistence, trust boundaries, external dependencies, authentication/spend or developer workflow. Do not use ADRs for trivial edits.
- Do not silently rewrite accepted history. If a decision changes, add a new ADR and mark the old one superseded.
- Product capabilities that do not exist yet should not get speculative ADRs; record open questions in research notes and decide when implementing the slice.
- Keep ADRs concise and link to deeper documents instead of duplicating them.

## Index

| ADR                                                              | Title                                                                                       | Status   | Date       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------- | ---------- |
| [0001](0001-single-package-node-26-pnpm.md)                      | Single-package TypeScript application on Node.js 26 LTS with pnpm                           | Accepted | 2026-12-17 |
| [0002](0002-typescript-7-native-with-typescript-6-lint-alias.md) | TypeScript 7 native compiler with a TypeScript 6 compatibility alias for type-aware linting | Accepted | 2026-12-17 |
| [0003](0003-zod-config-and-pino-logging.md)                      | Fail-fast configuration with Zod and structured Pino logging                                | Accepted | 2026-12-17 |
| [0004](0004-vitest-unit-and-cli-integration.md)                  | Vitest for unit tests and process-level CLI integration tests                               | Accepted | 2026-12-17 |
| [0005](0005-versioned-ai-native-repository-context.md)           | Versioned, least-privilege AI-native repository context                                     | Accepted | 2026-12-17 |
| [0006](0006-defer-product-integrations-and-subscription-auth.md) | Defer product integrations and separate subscription auth from metered API billing          | Accepted | 2026-12-17 |
| [0007](0007-verify-in-ci-with-pinned-actions.md)                 | Verify every change in GitHub Actions with SHA-pinned, least-privilege automation           | Accepted | 2026-12-17 |
| [0008](0008-local-control-plane-slice.md)                        | Local control-plane slice with SQLite, sandboxed verification and a web ledger              | Accepted | 2026-12-20 |
