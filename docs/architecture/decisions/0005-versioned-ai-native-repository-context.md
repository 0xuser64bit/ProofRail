# ADR-0005: Versioned, least-privilege AI-native repository context

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

- Claude Code and future coding agents start each session without conversation history. Product context, architectural boundaries, engineering rules, security invariants and review expectations must live in the repository so agents can work consistently and humans can review changes to that context.
- Claude Code documentation (checked 2026-12-16) defines distinct mechanisms: root `CLAUDE.md` loads every session and should stay under 200 lines; `.claude/rules/*.md` can be path-scoped with `paths:` frontmatter; project skills in `.claude/skills/<name>/SKILL.md` load on demand; subagents in `.claude/agents/*.md` can have restricted tools; hooks and permissions live in `.claude/settings.json`.
- `CLAUDE.md` and rules are context, not enforcement. Hard limits rely on permissions/settings, deterministic hooks, review and tests. Blanket permission bypasses, secrets in project config or unreviewed MCP servers would weaken the repository's security posture.
- Proofrail's product invariants—preserved test integrity, protected quality gates, independent verification, recoverable/idempotent orchestration, isolated untrusted execution, secret isolation, human approval and reproducible evidence—need a repeatable review procedure so agents do not merely optimize for a passing command.
- Claude Code development subagents must not be confused with Proofrail's future autonomous Omega agents, which will be product runtime components with durable state, budgets, tool isolation and evidence.

## Decision

1. **Concise root context:** commit a root `CLAUDE.md` under 200 lines covering product, foundation scope, the eight invariants, implemented architecture, commands, engineering rules, AI review workflow and documentation map. Do not import large documents; point to them.
2. **Path-specific rules:** keep focused instructions in `.claude/rules/` (`typescript.md`, `security.md`, `testing.md`, `architecture.md`) using `paths:` frontmatter, without duplicating the root file or each other.
3. **Project review skill:** commit `.claude/skills/proofrail-review/SKILL.md` as a read-only, repeatable process covering seven areas: test-integrity preservation, security and secrets, untrusted repository execution, Omega persistence and idempotency, SonarQube quality-gate integrity, human approval boundaries, and verifiable execution evidence. It classifies findings, requires evidence and defines an explicit output template and verdict rules.
4. **Specialist read-only reviewers:** commit two project subagents, `architecture-reviewer` and `security-reviewer`, each with `tools: Read, Grep, Glob` (no Bash, write tools, MCP, hooks or Agent). They review files provided by the caller and report cited findings; they do not edit or execute commands. Their prompts state that they are development assistants, not Omega runtime agents.
5. **Conservative settings and deterministic hook:** `.claude/settings.json` keeps `defaultMode: "default"`, disables bypass-permissions mode, blocks file-tool reads and writes outside working directories, denies `.env*` read/edit paths, asks before `git push` and `gh pr merge`, and registers a `PostToolUse` hook on `Edit|Write`. The hook runs a committed ESM script without a shell, validates JSON input, resolves real paths to ensure the edited file is inside the project/cwd, invokes local Prettier via `node`, and exits 2 with a concise message on formatting failure. No hooks perform network access, no credentials are stored and no MCP server is configured.
6. **Routing map and tests:** `docs/ai/context-map.md` routes tasks to context, distinguishes Claude Code subagents from future Omega agents and lists deferred MCP integration points. `tests/claude-config.test.ts` guards the CLAUDE.md line limit, permission settings, read-only reviewer tools, skill coverage, rule frontmatter and hook behavior (including ignoring files outside the project).

## Consequences

- **Positive:** agents get consistent, reviewable context without giant prompts or relying on chat history; security constraints and review criteria are explicit; read-only reviewers add independent perspectives; the formatting hook keeps edits consistent; contract tests catch drift in critical settings.
- **Negative / trade-offs:** these files require maintenance whenever architecture, commands, rules, tools or settings change. The read-only subagents cannot run tests or inspect diffs via shell, so the caller must supply diff context and independently verify findings. The hook requires local Prettier to be installed (`pnpm install`) and reports a clear error otherwise. Enforcement is still layered: tests cannot replace a real Claude Code session.
- **Validation limitation:** the Claude Code CLI was not installed in the foundation environment, so `claude doctor` and live slash-command behavior were not exercised. Repository contract tests validate structure and hook behavior; a maintainer should run `/proofrail-review`, `/context` and `/doctor` in a real Claude Code session before relying on the configuration operationally.
- **No runtime coupling:** none of this configuration is loaded by the Proofrail Node.js application, shipped in `dist/`, or treated as an Omega agent. Product agents remain a future ADR-governed implementation.

## References

- [Claude Code memory and rules](https://code.claude.com/docs/en/memory), [Skills](https://code.claude.com/docs/en/skills), [Subagents](https://code.claude.com/docs/en/sub-agents), [Hooks](https://code.claude.com/docs/en/hooks), [Permissions](https://code.claude.com/docs/en/permissions), [Settings](https://code.claude.com/docs/en/settings)
- [AI context map](../../ai/context-map.md)
- [Tooling research](../../research/tooling.md)
- [Product brief](../../product/brief.md)
