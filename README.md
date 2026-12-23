# Proofrail

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=0xuser64bit_ProofRail&metric=alert_status)](https://sonarcloud.io/project/overview?id=0xuser64bit_ProofRail)
[![CI](https://github.com/0xuser64bit/ProofRail/actions/workflows/ci.yml/badge.svg)](https://github.com/0xuser64bit/ProofRail/actions/workflows/ci.yml)

**A night crew that fixes small SonarQube issues while you sleep, and proves each fix before you see it.**

An agent can turn a red build green by quietly weakening a test. Proofrail is built around that
problem. Omega agents pick one safe issue, Tirion writes the fix, Proofrail checks that no test was
weakened, and SonarQube analyses that exact change. Then it stops and waits for a person. It never
approves or merges anything.

**[Watch the demo video](https://drive.google.com/file/d/1odglYJXwk38BIW8kLVKEm_RLJ-WN0rZE/view)** (2:31): Tirion, the agents at work, and the pull-the-plug test.

## Try the pull-the-plug test

No keys, no accounts, about a minute including the install:

```sh
pnpm install --frozen-lockfile
pnpm nightshift:demo
```

It kills a real process with `SIGKILL` in the middle of a repair, restarts it, and counts what ran:
`fetch=1 triage=1 repair=2 verify=1 report=1`. Only the interrupted step runs again. The agents in
this demo are scripted and its output says so.

With live agents, close the terminal while `nightshift start` is working, then run the same command
again. It finds the interrupted shift and carries on from its last saved step.

## The morning report

This one is from a [recorded run](runs/gate-run-2026-12-23/) on our small sample project. We killed the
process during the repair and started it again. It kept the finished steps, Tirion's fix passed
Proofrail's checks, and SonarQube cleared that exact commit. Then it stopped for a person.

<img src="docs/images/night-report.png" width="560" alt="Morning report: one fix needs review, and the process died once and carried on">

`nightshift report --voice` also reads it aloud:
[night-report.m4a](runs/gate-run-2026-12-23/night-report.m4a).

## What happens in a shift

```text
 SonarQube issues
        |
        v
 triage planner (Omega agent)        picks one small, source-only issue, or none
        |
        v
 work-order guard (code)             rejects unknown issues, tests, CI and config files
        |
        v
 Tirion (supervised worker)          writes the fix, sandboxed, with no approval prompts
        |
        v
 Proofrail verification (code)       compares tests with a trusted baseline, runs them sandboxed
        |
        v
 SonarQube candidate gate            analyses a commit of this exact change
        |                 \
        | passes           \ fails: gate analyst (Omega agent) briefs Tirion for one more try,
        v                    then verification and SonarQube run again
 morning report                      what needs you, what went wrong, what got done
        |
        v
 a person decides
```

Models choose and explain. Code decides: the SonarQube verdict, the test-integrity check and the final
status are never a model's opinion. Every step is checkpointed by Omega, so a crash costs one step.

## Evidence

| Claim                         | Where to check                                                                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Quality gate passes on `main` | [SonarQube Cloud project](https://sonarcloud.io/project/overview?id=0xuser64bit_ProofRail)                                                                                                                                     |
| Real repairs by Tirion        | [`shift_…15a426`](runs/shift_20261222154806773_15a426/), [`shift_…b292ca`](runs/shift_20261222161134172_b292ca/)                                                                                                               |
| SonarQube cleared a fix       | [`runs/gate-run-2026-12-23`](runs/gate-run-2026-12-23/), commit `de94df1`, also in [SonarQube's own record](https://sonarcloud.io/summary/new_code?id=proofrail-sample-target&pullRequest=shift_20261223135002594_f3d521_gate) |
| Failures are kept, not hidden | [`shift_…be2960`](runs/shift_20261222152441939_be2960/), a SonarQube request that failed                                                                                                                                       |
| Outage kept in the log        | [`shift_…e30b62`](runs/shift_20261223102416114_e30b62/) and the next two rounds failed when our Claude usage limit ran out; the watcher kept going                                                                             |
| Unattended run log            | [`runs/watch.jsonl`](runs/watch.jsonl), checked by `node scripts/verify-watch-evidence.mjs`                                                                                                                                    |

The unattended run used `nightshift watch`. The SonarQube candidate gate, automatic recovery and the
whole-night report were added while it was running, so its log does not show them. The gate run is
separate: it took under three minutes, with a person present, and does not count towards the six hours.

## Requirements

- Node.js **26.15 or newer, but earlier than 27** (`.nvmrc` pins 26.15.0).
- pnpm **12.29.0** (pinned by `package.json`).
- Git with a configured author identity.
- For verification: macOS `sandbox-exec` or Linux `bubblewrap` (`bwrap`). Missing confinement fails
  closed; there is no unsandboxed fallback.
- No credentials or paid services are needed for the local control plane or keyless demo. Live agent
  runs need an authorized Omega model, a configured Tirion provider, and SonarQube project access.

## Control plane quick start

```sh
pnpm install --frozen-lockfile
pnpm dev serve
```

Open `http://127.0.0.1:4319`, then:

1. Add a local git repository on the **Repositories** page.
2. Capture a trusted baseline at `HEAD`.
3. Start verification for `working-tree` or a git ref with the repository's verification command.
4. Inspect integrity findings, command output, sandbox status, and evidence.
5. Approve or reject the run. Approving any run with findings requires a reviewer note.
6. Promote an approved run to create `draft-pr.md`, `evidence.json`, and `candidate.patch` under the
   local store's `artifacts/<runId>/` directory.

## CLI

| Command                                                                          | Purpose                                                                    |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `proofrail serve [--host h] [--port p] [--store dir]`                            | Start the dashboard, API, SSE stream, and run processor.                   |
| `proofrail doctor [--json]`                                                      | Check configuration, store, Git, and sandbox readiness.                    |
| `proofrail repo add <path>` / `repo list`                                        | Register or list local repositories.                                       |
| `proofrail baseline capture --repo <path> [--ref HEAD]`                          | Capture an immutable trusted baseline.                                     |
| `proofrail verify --repo <path> --command <cmd> [--candidate working-tree\|ref]` | Analyze and independently verify a candidate.                              |
| `proofrail runs list` / `runs show <id>`                                         | Inspect runs and their evidence.                                           |
| `proofrail review <runId> --decision approve\|reject --reviewer <name>`          | Record an append-only human decision.                                      |
| `proofrail promote <runId>`                                                      | Idempotently generate an approved run's local draft bundle.                |
| `proofrail nightshift run --repo <path> --command <cmd>`                         | Run the live Omega + Tirion + SonarQube repair workflow.                   |
| `proofrail nightshift start ... --interval <seconds>`                            | Recover an interrupted shift, then run, gate and report.                   |
| `proofrail nightshift resume --repo <path> --command <cmd>`                      | Finish an interrupted shift and stop.                                      |
| `proofrail nightshift gate ... --shift <id>`                                     | Have SonarQube analyse a completed shift's exact change.                   |
| `proofrail nightshift report [--voice]`                                          | Write the one-page morning report; `--voice` also writes night-report.m4a. |
| `proofrail nightshift watch ... --interval <seconds>`                            | Run sequential unattended shifts with heartbeat logs.                      |
| `proofrail nightshift demo`                                                      | Prove SIGKILL/resume keylessly; not six-hour evidence.                     |

From this repository, prefix commands with `pnpm dev` (for example, `pnpm dev doctor`). Query
commands support `--json` and `--store`; logs go to stderr so JSON stdout remains machine-readable.
`verify` exits 0 for passed, 3 for needs review, and 1 for failed, cancelled, or error outcomes.

## Integrity, isolation, and evidence

- Existing test-file modifications and protected test/CI/gate/config changes require review. New
  tests and assertions are allowed unless they introduce skip or focus directives.
- Working-tree snapshots exclude `.git`, local store state, environment files, credential paths, and
  other private files. Symlink-traversing paths are rejected.
- Sandboxes use a sanitized environment, deny network access, and confine writes to the run
  directory. Output is capped and redacted; timeouts and cancellation kill the process group.
- Evidence payloads are SHA-256 hashed and scoped to each run attempt. Requeued attempts replace
  their transient evidence; human review decisions are append-only.
- Draft artifacts record SHA-256 digests and are re-verified on download. Working-tree promotion
  re-checks the candidate digest before and after bundle generation and fails if the tree drifted.
- SQLite is owner-permission protected, not encrypted or tamper-evident against a host-level attacker.

## Development and verification

```sh
pnpm check        # format, lint, typecheck, unit/integration tests, build, smoke test
pnpm test:e2e     # Playwright browser flows and Axe accessibility scans
```

Tests are hermetic and do not require credentials or paid services. Browser tests use a deterministic
verification double; the real sandbox runner is covered by Vitest. See [CONTRIBUTING.md](CONTRIBUTING.md)
for the development workflow and [the threat model](docs/security/threat-model.md) for controls and
residual risks.

## Night Shift setup

Live runs need an Omega model, a Tirion provider and a SonarQube project. The
[Night Shift runbook](docs/nightshift.md) covers setup, unattended runs, recovery and evidence.

## Known limitations

- Linux `bwrap` invocation is structurally tested but still needs execution-based verification on a
  Linux host. Sandboxes do not enforce strict CPU, memory, or disk quotas.
- Git-ref candidates do not include installed dependencies; working-tree snapshots copy only root
  `node_modules`. Submodule contents are not materialized.
- Test parsing uses deterministic heuristics; every modified existing test file still needs review.
- The local server has no authentication or TLS and should remain on loopback.
- Browser coverage is Chromium-only. Draft bundles are local files, not remote pull requests.

## Built with

Tirion wrote the crash recovery, SonarQube candidate gate, night report and evidence checker, and it
makes every repair the night crew delivers. Claude Code and OpenCode were also used, including for the
original control plane.

## License

Proofrail is available under the [MIT License](LICENSE).
