# Night Shift runbook

Proofrail's night crew handles one recurring chore: it reads open SonarQube issues, selects a small
source-only repair, delegates it to Tirion, independently verifies the working tree, and writes a
morning report. It never approves or merges a pull request.

## Architecture

```text
SonarQube issues + current project gate
                  |
                  v
       Omega triage-planner agent
                  |
                  v
       deterministic work-order guard
                  |
                  v
       supervised Tirion CLI worker
                  |
                  v
  Proofrail integrity + sandboxed verification
                  |
                  v
      Omega morning-evidence-reporter
                  |
                  v
  runs/<shiftId>/morning-report.md + summary.json
```

The SonarQube gate in this flow is a **current project/main-branch snapshot**, not proof that the
uncommitted candidate passed SonarQube. Candidate analysis requires a real CI/PR analysis outside this
slice.

## Install

1. Install Node 26.15, pnpm 12.29, and Git.
2. Install dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

3. Install the CLIs:

   ```sh
   npm install --global @future-agi/omega@1.9.0
   curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
   ```

4. Configure Tirion interactively and choose a model/provider you are authorized to use:

   ```sh
   tirion auth login
   tirion doctor --json
   ```

   The worker runs Tirion with its own `--shell-sandbox required`; Omega's outer shell confinement is
   intentionally off for the CLI process because macOS Seatbelt blocks Claude Code keychain access.

   For an existing Claude Code Pro sign-in, the non-secret `.env` route below is also supported without
   creating an API-billed route:

   ```sh
   PROOFRAIL_TIRION_PROVIDER_PROFILE=claude_code
   PROOFRAIL_TIRION_MODEL=claude-sonnet-4-6
   ```

5. Set `OMEGA_MODEL` for the Omega agents. `claude-code:sonnet` reuses your local Claude Code Pro/Max
   sign-in through Omega's CLI adapter and requires no API key. A local Ollama model (`ollama:<model>`)
   also works when Ollama is running. Copy `.env.example` to `.env`, set `SONAR_PROJECT_KEY`, and add
   `SONAR_TOKEN` only if the project requires it. Never commit `.env`.

6. For SonarCloud analysis, generate coverage and run the configured scanner:

   ```sh
   pnpm test:coverage
   pnpm sonar
   ```

   The scanner reads `sonar-project.properties` and `SONAR_TOKEN` from the environment. Do not disable
   or weaken the project's quality gate to make a run pass.

7. Make the target repository available locally and use its real verification command. Proofrail
   requires macOS `sandbox-exec` or Linux `bubblewrap`; verification fails closed without one.

## Keyless pull-the-plug proof

```sh
pnpm nightshift:demo
```

This runs two scripted Omega agents around deterministic tools, kills a real child with `SIGKILL`
during repair, resumes from disk, and checks these effect counts:

```text
fetch=1 triage=1 repair=2 verify=1 report=1
```

The repair count is two because the interrupted in-flight step retries. Completed steps do not repeat.
The report and summary are written under `runs/shift_demo_*/`. **This is not six-hour evidence and does
not call Tirion, SonarQube, a model vendor, or a real target repository.**

## Run one live shift

```sh
node --env-file=.env src/main.ts nightshift run \
  --repo /path/to/real-repository \
  --command "pnpm test"
```

Or export the environment and use `pnpm nightshift:run ...`. The command prints the shift id and report
path. If SonarQube has no eligible open issues, the shift ends honestly as `no_action` without calling
Tirion or verification. Review any generated Proofrail run through the normal dashboard/CLI. Only a
human can approve it; only an approved run can generate a local draft bundle.

To resume a crashed shift:

```sh
node --env-file=.env src/main.ts nightshift run \
  --repo /path/to/real-repository \
  --command "pnpm test" \
  --resume shift_your_id
```

Resume reloads the original input and latest checkpoint. Do not change the graph while resuming an old
checkpoint. An interrupted side effect can run again; inspect the target working tree before retrying.

## Run unattended for six hours

```sh
node --env-file=.env src/main.ts nightshift watch \
  --repo /path/to/real-repository \
  --command "pnpm test" \
  --interval 1800
```

The watcher runs immediately and then every 30 minutes. It does not overlap shifts. Keep the machine
awake and do not answer agent permission prompts; `fail-on-ask` is intentional. Let it run continuously
for at least six hours during the hackathon.

Verify the recorded span with the Tirion-built script:

```sh
node scripts/verify-watch-evidence.mjs
```

It prints a JSON summary (`ok`, `startedAt`, `lastEventAt`, `spanHours`, `minHours`, `eventCount`,
`heartbeatCount`, `shiftFinishedCount`) and exits non-zero unless `watch.started` and later heartbeat or
shift events span at least six hours. Use `--min-hours <number>` to override the default.

Evidence:

- `runs/watch.jsonl` proves watcher activity, idle heartbeats, failures, and shutdown.
- `runs/<shiftId>/events.jsonl` proves Omega step/checkpoint timestamps.
- `runs/<shiftId>/morning-report.md` and `summary.json` record the outcome.
- The Proofrail SQLite store contains independent verification evidence and any human decisions.

Review and commit genuine evidence only. Demo directories and local checkpoints/worker state are
ignored by Git. Never fabricate or edit timestamps.

## Sample repair target

`examples/nightshift-sample-target/` is a one-issue target repository used to exercise the full live
repair path against SonarQube Cloud project `proofrail-sample-target`. Copy it to a separate path and
initialize its own Git repository (see its README) so Proofrail snapshots only that target.

Genuine completed evidence from real live shifts is committed under:

- `runs/shift_20261222154806773_15a426/` — `typescript:S2871` fixed by Tirion and verified by
  Proofrail (`run_59fad51607487c145e0c`, passed).
- `runs/shift_20261222161134172_b292ca/` — the live demo-target repair shown in the demo video
  (`run_42d5d6fca1102b90bfea`, passed).

A live repair does not merge or approve anything. After the sample fix was applied, a fresh manual
SonarQube analysis reported 0 open issues and a passing gate for `proofrail-sample-target`.

## Morning report

Every shift writes a report from actual step outputs. The dashboard's **Copy morning report** action is
a separate current-ledger snapshot: it includes the human-decision queue, latest runs, all-time totals,
policy, and sandbox readiness. It explicitly says that recent runs are not a complete overnight history
and warns when the SSE connection may be stale.

## Three-minute demo plan

Keep the video honest and within three minutes:

1. **0:00–0:20 — chore and trust problem.** Show one real SonarQube issue and the two-agent flow.
2. **0:20–0:45 — Tirion.** Show actual Tirion development/headless usage and its required sandbox /
   `fail-on-ask` settings. Do not imply earlier tools were Tirion.
3. **0:45–1:20 — live night shift.** Show the Omega agents, work-order handoff, worker session, and
   timestamped events.
4. **1:20–2:00 — pull the plug.** Kill the process mid-job, restart with `--resume`, and show the saved
   checkpoint plus completed-step non-repetition.
5. **2:00–2:30 — morning handoff.** Open the report, Proofrail evidence, human-decision queue, and local
   draft bundle. State failures and limitations plainly.
6. **2:30–2:50 — quality gate.** Show the real SonarQube Cloud project and passing unchanged gate on
   `main`. Do not present it as candidate analysis.
7. **2:50–3:00 — close.** Link the genuine six-hour log and tell the reviewer exactly how to rerun the
   keyless crash proof.

## Submission checklist

- [ ] Public GitHub repository with MIT license and no secrets.
- [ ] Tirion is the primary build tool; other tools are disclosed in the README.
- [ ] SonarQube Cloud project imported and the unchanged event quality gate passes on `main`.
- [ ] Real Omega agents ran unattended for at least six continuous hours during the hackathon.
- [ ] Genuine watcher/workflow logs retained and reviewed.
- [ ] Pull-the-plug test shown in a video of three minutes or less, with Tirion and the agents visible.
- [ ] Tirion/Omega feedback form completed.
- [ ] Optional X and LinkedIn links submitted before the deadline; Omega starred for the draw.
