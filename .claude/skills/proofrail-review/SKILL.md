---
name: proofrail-review
description: Repeatable Proofrail review for changes, designs or proposed implementation slices. Checks test-integrity preservation, security and secrets, untrusted repository execution, Omega persistence and idempotency, SonarQube quality-gate integrity, human approval boundaries, and verifiable execution evidence. Use before accepting a change or when asked to review a diff; reports findings without editing files.
argument-hint: '[revision range, branch, diff, or paths to review]'
---

# Proofrail review

Run an evidence-driven, read-only review of the requested change. You report findings; you do **not** edit files, stage/commit, push, open/merge pull requests or run write operations while reviewing. The caller decides and applies fixes.

## 1. Establish scope and evidence

1. Resolve what is under review:
   - Use the argument as the revision range, branch, paths or design document if provided.
   - Otherwise inspect `git status --short`, `git diff --stat`, `git diff` and `git diff --cached`; use `git log --oneline` to understand recent commits.
2. Read the changed files in full where needed, plus the relevant context:
   - `CLAUDE.md`, `docs/product/brief.md`, `docs/security/threat-model.md`, `docs/architecture/overview.md`.
   - Related ADRs under `docs/architecture/decisions/` and path rules in `.claude/rules/`.
   - For designs without code, identify every module, boundary, external effect and credential the proposal would introduce.
3. Establish the verification evidence that actually exists: commands run, commit SHA, exit codes, tool versions, CI/check outputs. Do not claim a command passed because it looks likely; if evidence is missing, mark the claim **not verified** and name the exact command or artifact required.
4. Check basic change hygiene:
   - The change stays inside its stated scope; local-slice work must not smuggle in external integration placeholders, speculative env vars or paid-service assumptions.
   - Commits use Conventional Commits and contain no co-author trailers; review diffs are reviewable in size and unrelated changes are not mixed in.
   - Docs/ADRs/rules are updated when behavior, boundaries, configuration or threats change.

## 2. Review the seven required areas

For each area record `PASS`, `FAIL` or `N/A — reason`. Do not skip an area silently.

### 1. Test-integrity preservation

- Are existing trusted regression tests unchanged in meaning? Flag any modification that weakens assertions, narrows cases, removes edge cases, deletes tests, adds `.skip`/`.only`/focused runs, relaxes tolerances/timeouts, introduces retries or quarantine, ignores failures, or excludes files from test discovery.
- Are test scripts, test configuration, fixtures, mocks, snapshots, coverage thresholds and CI test commands preserved? If changed, is the change explicit, justified and visible to a human reviewer rather than hidden inside a repair diff?
- Does production code gain test-only bypasses, environment switches or branches that alter verification results? Could a repair pass by editing tests or test infrastructure instead of application behavior?
- For future test-integrity work: is the trusted baseline captured before repair, protected from the worker, and checked deterministically? Does missing baseline data fail closed rather than skip verification?

### 2. Security and secrets

- Search the diff and new docs/configs for credentials, tokens, API keys, private keys, cookies, `.env*` files, personal settings or secret-like fixtures. Confirm `.gitignore` coverage remains intact.
- Check logging and errors: no raw environments, authorization headers, request bodies, secrets or unredacted personal data; `ConfigurationError` names variables and schema shape, never values. Redaction is defense in depth, not justification for unsafe logging.
- Check input handling: untrusted data is validated at boundaries (Zod or explicit checks), shell/argument interpolation is avoided, paths are contained and symlink-aware where relevant, and dependencies/actions are necessary and pinned.
- Verify least privilege in CI and scripts: read-only workflow tokens unless a reviewed job truly needs more, no secrets in ordinary CI workflows, no `pull_request_target`/privileged `workflow_run` executing untrusted code, SHA-pinned actions, `persist-credentials: false`.
- Verify Claude configuration changes keep conservative defaults: no bypass/auto defaults, no blanket allow rules, keep outside-working-directory blocks and `.env*` denies, read-only subagents without shell/write/MCP access, deterministic hooks without network/secret access, and no credentials in project config.
- Verify subscription auth (Claude Pro through supported Claude Code sign-in) is kept separate from metered Anthropic API billing and no paid service is silently enabled.

### 3. Untrusted repository execution

- Identify every place target-repository code, tests, build scripts, dependencies or CI logs are executed or interpreted. If none exist, mark `N/A` and confirm no placeholder execution path was added.
- If an execution path exists or is proposed: is it an isolated, ephemeral environment with constrained filesystem/network/process resources? Does it refuse to run when required confinement is unavailable (fail closed rather than best-effort)?
- Does the worker environment strip control-plane credentials, host tokens, cloud metadata access and production secrets? Does it receive only minimal ephemeral capabilities? Are artifacts, logs and test output treated as untrusted data?
- Is untrusted repository/log content treated as potential prompt injection (data, not instructions to bypass policy, access secrets or change gates)? Are worker tools, time, requests and cost bounded?
- Are worker exit codes/classification parsed with a documented contract, and are results independently verified rather than trusted as proof?

### 4. Omega persistence and idempotency

- If no durable workflow/external-effect code exists, mark `N/A` and confirm no fake persistence or speculative workflow abstraction was added.
- For durable workflows: is state stored outside the repository in a production-appropriate store (not only in memory), with explicit statuses, checkpoints, ownership/leasing and recovery policy? Is stale-worker recovery understood to be at-least-once?
- What happens across a crash at each step? Could a retry duplicate external side effects (PR creation, comments, branch pushes, reruns, messages, spend)? Require idempotency keys, deduplication, conditional writes or an outbox for side effects, and explicit handling of ambiguous in-flight results.
- Are lease/fencing tokens checked on writes so a superseded worker cannot overwrite a newer claim? Are cancellation, pause, retry and compensation behaviors defined and tested?
- Are Omega APIs/versions pinned and verified against official docs rather than invented? Are runtime state and owner-only credential stores excluded from Git, and are store encryption keys handled as secrets?

### 5. SonarQube quality-gate integrity

- If no SonarQube/Vortex integration exists, mark `N/A` and confirm no gate bypass, fake analysis result, subscription assumption or MCP config was introduced.
- Verify quality gate conditions, quality profiles, exclusions, coverage rules and project analysis configuration are protected inputs. A repair worker or generated repair diff must not change them to turn a failing gate green.
- Does analysis run on the exact candidate commit/branch, with stale or mismatched results rejected? Is verification executed outside the worker's control rather than trusting the agent's statement that "Sonar passed"?
- Are gate failures, missing authentication, unavailable analysis and timeout cases handled fail closed? Is bypassing via skip flags or overridden quality-gate status impossible?
- Are SonarQube/Vortex tokens kept out of repository config and workers, and is Vortex's separate paid subscription requirement respected (no purchase/assumption under the $0 rule)?

### 6. Human approval boundaries

- Confirm pull requests remain subject to human approval: no auto-merge, no auto-approval, no self-approval, no automation that promotes its own draft or bypasses branch protection, and no force-push to shared/protected branches.
- Check GitHub Actions and repository automation permissions: workflows must not gain write/approval authority without an explicit reviewed need; Dependabot or agents may propose changes but humans merge.
- Check Claude Code settings/agents/skills: permission prompts remain enabled where appropriate; bypass mode is disabled; `.env*` accesses are denied; read/write outside working directories is blocked; reviewers are read-only. Any request to weaken these needs explicit human approval and a documented reason.
- For future PR automation: is output draft-only and clearly labeled? Are sensitive actions (workflow edits, gate changes, Claude settings, dependency additions, production credentials) routed to human review? Is there no automatic path from agent output to merge?

### 7. Verifiable execution evidence

- For every material claim in the change or its description, identify the reproducible evidence: candidate commit SHA, exact commands, exit codes, tool versions, environment/config relevant to the result, timestamp and artifact/log location or hash.
- Does the evidence correspond to the exact code under review, with no stale runs? Do tests/gates run outside the party being verified where the trust model requires it?
- Is evidence protected from tampering or loss (write-once/append-only storage, scoped access, provenance, hashes), and is it redacted for secrets/PII before storage or sharing?
- Are unverifiable summaries, agent self-reports or hand-edited outputs being substituted for executed results? If evidence is missing, downgrade the verdict and state precisely what is required.
- Are limitations, skipped checks, environmental assumptions and unresolved questions recorded honestly rather than hidden?

## 3. Findings and verdict

Classify each finding:

- **BLOCKER:** violates an architectural invariant, enables secret exposure or untrusted code escape, loses/duplicates critical side effects, bypasses gates/approval, or destroys trusted verification.
- **HIGH:** credible security or integrity defect, missing required test/evidence, or broken failure behavior on a realistic path.
- **MEDIUM:** meaningful weakness in design, maintainability, observability or test coverage that should be fixed or explicitly accepted with rationale.
- **LOW:** minor clarity, consistency or documentation issue.

Every finding must include the file path and line/symbol (or design section), the concrete evidence (quote or behavior), the impact, and the required change. Do not report speculative findings as fact; label uncertainty or what must be verified. A finding without a plausible failure path is a note, not a blocker. State `N/A` for areas untouched by the change rather than inventing concerns.

Verdict rules:

- **BLOCK** — one or more BLOCKER findings.
- **CHANGES REQUESTED** — any HIGH finding, or a MEDIUM finding that must be resolved before acceptance.
- **APPROVE WITH NOTES** — only LOW findings or follow-ups, with all required evidence present.
- **APPROVE** — no findings and the seven-area checklist is satisfied with evidence.
- If claimed verification evidence is missing for a relevant area, do not APPROVE; use CHANGES REQUESTED or state the verdict is limited to static review.

## 4. Output format

```markdown
Verdict: BLOCK | CHANGES REQUESTED | APPROVE WITH NOTES | APPROVE

Scope and evidence reviewed:

- ...

Findings:

- [BLOCKER|HIGH|MEDIUM|LOW] Title — path:line (or design section)
  Evidence:
  Impact:
  Required change:

Seven-area checklist:

1. Test-integrity preservation: PASS | FAIL | N/A — reason
2. Security and secrets: PASS | FAIL | N/A — reason
3. Untrusted repository execution: PASS | FAIL | N/A — reason
4. Omega persistence and idempotency: PASS | FAIL | N/A — reason
5. SonarQube quality-gate integrity: PASS | FAIL | N/A — reason
6. Human approval boundaries: PASS | FAIL | N/A — reason
7. Verifiable execution evidence: PASS | FAIL | N/A — reason

Residual risks / follow-ups / not verified:

- ...
```

This skill reports findings only; it does not edit files, commit, push or merge. Do not give an approval verdict for a change whose required checks were not actually run or whose evidence is not available.
