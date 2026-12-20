# ADR-0006: Defer product integrations and separate subscription auth from metered API billing

- **Status:** Accepted
- **Date:** 2026-12-17

> Note (2026-12-20): External integrations remain deferred. ADR-0008 implements the local control-plane slice and replaces the run-once shell; references below to the shell describe the original foundation decision.

## Context

Proofrail will eventually connect several external systems, but none of their product workflows exist yet. Implementing clients, MCP servers, environment variables or placeholder adapters now would freeze assumptions before requirements and security controls are designed.

Research findings that materially affect future design (details and links in `docs/research/tooling.md`):

- **Omega** is a TypeScript agent runtime with durable runs, stores, leases and journaled side-effecting epochs. Its documented GA is v1.0.1 while npm showed newer `@future-agi/omega-core`; it requires Node `>=22.18.0`. Its `anthropic:`/`claude:` provider routes use `ANTHROPIC_API_KEY` and are **metered API billing**. Omega does **not** accept Claude plan tokens for arbitrary model calls. A Claude subscription works only through the local, unmodified Claude Code binary in the `omega code-worker chat --provider claude-code` route (or `omega login --reuse`), which strips Anthropic API keys from the child environment.
- **Tirion** is a Sonar beta coding agent (0.4.0 on 2026-12-15). It has a headless `--prompt` interface with `result-json`, exit classifications, session resume and permission/sandbox flags. Its **Claude plan** provider profile uses the local Claude Code sign-in (Claude Code >= 2.1.346, `claude auth login`) and keeps the credential inside Claude Code. Plan limits can be exceeded into “billed past your plan” spend if the account permits it. Default shell sandbox is best-effort; untrusted repository work requires explicit stricter confinement (`--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, network denial, credential hiding).
- **SonarQube Cloud / Vortex** requires a separate paid subscription (Enterprise or annual Team). Vortex restores CI analysis context from a long-lived branch and needs local file access, so the hosted HTTP MCP server cannot provide it; a local CLI/plugin/stdio MCP path is required. No entitlement exists for this foundation.
- **GitHub** operations will need least-privilege credentials, idempotent side effects and draft-only human-reviewed PR behavior. GitHub recommends avoiding privileged triggers with untrusted code and pinning Actions to full commit SHAs.
- The Night Shift competition budget allows **$0** additional expenditure. Claude Pro already exists; paid API credits, subscriptions, hosting and SonarQube plans must not be introduced silently.
- The development machine for the foundation had no Tirion, Omega, Claude Code CLI or SonarQube Cloud credentials installed.

## Decision

1. The foundation contains **no product integration code**: no Omega, Tirion, SonarQube/Vortex, GitHub API/webhook/PR automation, MCP configuration or model clients, and no speculative placeholders for them. Only the run-once shell, configuration/logging foundation, tests, tooling and documentation exist.
2. **Authentication separation is a hard rule:** using the existing Claude Pro subscription must go through supported Claude Code subscription authentication (for example Tirion's `claude-plan` profile backed by locally signed-in Claude Code). Metered Anthropic API usage (`ANTHROPIC_API_KEY`) must never be enabled silently as a substitute. Any future use of an API-billed provider requires explicit human authorization and a documented spend cap.
3. **No paid resource is created** for the foundation: no SonarQube Cloud project/subscription, no hosting, no API credits. Vortex integration is deferred until an existing authorized subscription and zero-extra-spend path are confirmed.
4. Each future integration gets its own dedicated, tested slice and ADR before code lands. At minimum it must specify:
   - the supported API/CLI version and pinned package versions (Omega docs vs npm drift must be resolved);
   - auth flow, secret storage, least-privilege scopes and fail-closed behavior when auth is absent or downgraded to paid usage;
   - the trust boundary and sandbox/isolation rules (workers never receive control-plane secrets);
   - idempotency/deduplication strategy for external side effects and recovery semantics;
   - verification independence and evidence format;
   - tests that do not require live paid services, plus a documented manual verification step.
5. **Omega/Tirion boundary is intentionally unresolved.** Omega has its own coding worker and a Claude Code route, while Proofrail intends Tirion as the coding worker. The product slice must decide how Omega orchestrates/delegates to Tirion headless (or why another supported composition is preferable) and record it in an ADR. Do not assume Omega can route arbitrary orchestration turns through Claude Pro.
6. **Intended MCP integration points** (GitHub, local SonarQube/Vortex where entitlement exists) are documented in `docs/ai/context-map.md` only. No `.mcp.json` is committed until an integration is implemented and reviewed.

## Consequences

- **Positive:** the foundation stays honest, small and credential-free; no stale adapter contracts or accidental spend; security invariants inform integration design before code exists; the team cannot confuse Claude Pro subscription auth with paid Anthropic API billing.
- **Negative / trade-offs:** product work must begin with integration spikes and ADRs rather than immediately coding workflows; some research answers (Omega/Tirion composition, Vortex entitlement, exact package versions) remain open and must be validated then.
- **Risk controls:** credential-free foundation, `.env` ignore rules, Claude Code deny/ask permissions, read-only reviewers, no bypass mode and threat-model documentation reduce accidental leaks now. Future workers still require real sandboxing and secret isolation before running untrusted repository code.

## References

- [Omega documentation](https://docs.futureagi.com/docs/omega), [Anthropic provider](https://docs.futureagi.com/docs/omega/integrations/models/anthropic/), [Setup and log in](https://docs.futureagi.com/docs/omega/chat/setup-and-login), [Durable runs](https://docs.futureagi.com/docs/omega/orchestration/durable-runs)
- [Tirion headless prompts](https://www.tirioncode.com/reference/automate/headless/), [Claude plan](https://www.tirioncode.com/reference/models/claude-plan/), [Subscriptions](https://www.tirioncode.com/reference/models/subscriptions/)
- [Sonar Vortex prerequisites](https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/ai-features/sonar-vortex)
- [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- [Tooling research](../../research/tooling.md), [Product brief](../../product/brief.md), [Threat model](../../security/threat-model.md)
