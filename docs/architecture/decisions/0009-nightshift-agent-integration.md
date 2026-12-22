# ADR-0009: Omega night-shift agents with supervised Tirion repairs

- **Status:** Accepted
- **Date:** 2026-12-21
- **Supersedes:** the integration deferral in the removed foundation ADR-0006

## Context

Night Shift requires a real agent team built with Tirion and running on Omega. Proofrail already had
trusted baselines, deterministic integrity analysis, required sandbox confinement, durable local
verification, hashed per-attempt evidence, human decisions, and idempotent local draft bundles, but
no agent or external-service integration.

The winning integration needs more than installed dependencies: Omega agents must hand work to each
other, resume without replaying completed steps, read SonarQube evidence, and delegate code changes to
Tirion without gaining merge authority.

## Decision

1. Pin `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` to 1.9.0.
   Never substitute the unrelated `@omega` npm scope. Compile against the published declarations;
   repository examples using private workspace names are not consumer API evidence.
2. Add an explicit workflow: input → SonarQube snapshot → triage agent → validated work order →
   supervised Tirion worker → independent Proofrail verification → morning-report agent → output.
   The Omega model adapter supports `claude-code:<model>` through the local Claude Code CLI
   (subscription sign-in, no API key, no tools), while catalog models still use
   `createProviderFromModel`.
   The two Omega agents have no tools. Deterministic host code validates the selected issue and all
   verification claims.
3. Persist every full checkpoint synchronously with atomic replacement under `runs/<shiftId>/`.
   Append timestamped operational events and keep a stable shift id across resumes. Use Omega's file
   tool journal with the same logical id. A resumed run receives a fresh Omega run id; the shift id is
   the stable external identity.
4. Supervise Tirion through Omega's `SubagentSupervisor`, `FileSubagentSessionStore`, and
   `LocalSandbox`. Use Tirion's verified headless flags: stdin prompt, `result-json`, Workspace access,
   `fail-on-ask`, required shell sandbox, no subagents, bounded model requests, and wall timeout.
   Ambient environment secrets are not inherited. Tirion authentication remains in its own protected
   configuration. Optional non-secret provider/model settings explicitly pass a selected route, such as
   an existing Claude Code Pro sign-in; no API-key or paid-provider fallback is created.
5. Use the SonarQube Cloud read-only issues and project-status APIs from the control plane. Bound and
   validate responses. Only source-file issues are eligible; protected, unsafe, and non-source paths
   are excluded before model selection and again during work-order validation.
6. Run the existing Proofrail CLI verifier with a sanitized environment and parse its actual run
   evidence. Worker exit zero, agent prose, and Omega workflow success are never verification.
7. Persist the final report as Markdown, JSON summary, and a durable `FileMemoryStore` episodic record.
   The dashboard can copy a separate current-ledger report with explicit scope and freshness caveats.
8. Provide a keyless scripted-model demo that kills a real child with `SIGKILL` during repair and
   verifies effect counts after resume. Mark it as demo evidence only. The unattended watcher is
   sequential, writes heartbeat/failure records, and never overlaps shifts.
9. Keep human approval and local promotion unchanged. No remote branch, pull request, approval, merge,
   or quality-gate mutation is implemented.

## Consequences

- **Positive:** real use of both sponsor stacks; independently testable without credentials; completed
  Omega supersteps are not replayed; existing integrity/sandbox/human controls remain authoritative;
  honest morning artifacts are available for every outcome.
- **At-least-once boundary:** a crash can repeat the in-flight step. Tirion uses a stable caller session
  id, but repository edits still need reconciliation. A crash after an external effect and before its
  checkpoint is not exactly-once. The demo proves process recovery, not power-loss durability.
- **SonarQube limitation:** the workflow reads the current project/main-branch gate and issues. It does
  not trigger or prove a fresh analysis of an uncommitted candidate. A draft PR/CI integration must
  supply that evidence before making candidate-gate claims.
- **Worker isolation limitation:** Omega local shell confinement and Tirion's required sandbox are not
  Docker-grade read isolation. Proofrail's verification command still has the stronger no-network,
  sanitized-environment, confined-write boundary. Use only repositories and worker credentials you are
  authorized to expose to the coding tool.
- **Operations:** the host must stay awake and the model/Tirion/SonarQube setup must remain available.
  The six-hour log is produced only by a real watch run, never by the demo.

## Verification

- Hermetic Vitest coverage for configuration, SonarQube parsing, worker supervision/timeouts,
  verification parsing, journal integrity, workflow handoffs, no-action behavior, scheduling, and a
  real child-process crash/resume.
- The crash test expects fetch/triage/report once, the interrupted repair twice, and verification once.
- Full repository gates and Playwright/Axe tests remain required before completion claims.

## References

- Omega cookbooks 39, 41, 46, and 52: https://github.com/future-agi/omega/tree/main/examples/cookbook
- Tirion headless automation: https://www.tirioncode.com/docs/automation/
- Tirion sandbox: https://www.tirioncode.com/docs/sandbox/
- SonarQube Cloud GitHub setup: https://docs.sonarsource.com/sonarqube-cloud/getting-started/github/
- Night Shift rules and scorecard: https://www.wemakedevs.org/hackathons/nightshift
