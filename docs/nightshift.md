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

`run` and `watch` read the current gate on `main`, which says nothing about an uncommitted change.
`start` and `gate` add the check below, so SonarQube judges the change itself.

## The candidate gate

```text
completed shift
      |
      v
snapshot: commit the exact change on a branch in a throwaway clone
      |
      v
SonarQube pull request analysis of that commit ---- passes ----> cleared
      |
      | fails
      v
sonar-gate-analyst (Omega agent) picks one finding and briefs Tirion
      |
      v
Tirion rework -> Proofrail verification -> new snapshot, second analysis
      |
      v
cleared, or held with a reason
```

- The snapshot is committed because SonarQube only looks at lines that differ from the base branch. In
  our tests an uncommitted bug passed the gate, and the same bug failed once it was committed.
- Code decides the verdict. A model cannot clear a change, and it cannot start a rework of a change
  that SonarQube passed.
- A missing token, a scanner failure or an unclear answer is `held`, never `cleared`.
- There is one rework at most. Cleared means ready for a person to review, not approved.
- No GitHub pull request is created. SonarQube Cloud accepts the analysis without one.

The verdict is in `runs/<shiftId>_gate/summary.json`, with the commit and tree that SonarQube analysed.
`nightshift gate --repo <path> --command <cmd> --shift <id>` runs the gate by hand. It exits with 0 for
cleared and 3 for held.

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

## Pull the plug on a live shift

1. Run `nightshift start --repo <path> --command <cmd>`.
2. While Tirion is working, close the terminal or run `kill -9` on the process.
3. Run the same command again.

`start` finds the interrupted shift, logs `watch.recovered` with the steps it kept, and carries on from
the last checkpoint. Killing Proofrail does not kill the Tirion process it started, so the resumed step
waits for that process to finish and then continues the same Tirion session. Two processes never repair
at once.

`nightshift resume` does the same for one shift and then stops. `nightshift run --resume <shiftId>`
resumes a shift you name. Do not change the workflow between the two runs.

## Run unattended for six hours

```sh
node --env-file=.env src/main.ts nightshift watch \
  --repo /path/to/real-repository \
  --command "pnpm test" \
  --interval 1800
```

Use `start` instead of `watch` for crash recovery, the candidate gate and the night report. `start` also
skips issues that already have a fix waiting for review, or that failed twice, so it does not repeat
the same repair every half hour.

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

`start` rewrites `runs/night-report.html` and `runs/night-report.md` after every round. Both cover the
whole night: what needs you, what went wrong, a timeline, what got done, and the files to check it
against. A gap in the log is reported and never counted as watched time. A night interrupted by a crash
and recovered is still one night.

```sh
proofrail nightshift report          # write it now, from runs/watch.jsonl
proofrail nightshift report --send   # also post it to PROOFRAIL_REPORT_WEBHOOK (Slack or Discord)
```

Every shift also writes its own report from actual step outputs. The dashboard's **Copy morning report** action is
a separate current-ledger snapshot: it includes the human-decision queue, latest runs, all-time totals,
policy, and sandbox readiness. It explicitly says that recent runs are not a complete overnight history
and warns when the SSE connection may be stale.

## Demo, form fields and final checks

See the [submission kit](submission.md).
