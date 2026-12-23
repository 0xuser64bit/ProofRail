# Tirion and Omega feedback notes

These notes come from building and running Proofrail's live Night Shift integration on 2026-12-22.
They are intended for the hackathon feedback form and are written from the actual failures observed,
not from a polished script.

## What worked

- **Tirion headless mode is a clean worker boundary.** Running `tirion --prompt - --format result-json`
  with `--access workspace`, `--shell-sandbox required`, and `--prompt-permission-mode fail-on-ask`
  made a supervised repair worker that could edit a target repository without interactive approvals.
- **Tirion produced real project code.** A headless Tirion session created
  `scripts/verify-watch-evidence.mjs`, then a second session refactored it to a single pass and fixed
  lint issues. The session trace showed the file reads, edits, shell checks, and cost breakdown.
- **Omega durability worked across the real workflow.** The workflow saved checkpoints after each
  superstep, persisted the tool journal, and resumed a killed workflow from the last completed step.
  The keyless demo showed `fetch=1`, `triage=1`, `repair=2`, `verify=1`, `report=1`.
- **Omega's subagent supervisor made the CLI worker observable.** Sessions and results were persisted
  to disk, the worker received only an explicit environment, and failures were reported in the morning
  report instead of being hidden.
- **The two-agent split was useful.** Triage produced a bounded work order; the reporter turned the
  real evidence into a morning report that admitted skipped work and failures.

## What broke

- **Minimal sandbox environments broke Claude Code authentication.** Omega's `LocalSandbox` with
  `inheritEnv: false` omitted `HOME`, `USER`, `LOGNAME`, and `SHELL`; Claude Code reported
  `loggedIn: false`. Passing the non-secret OS identity variables restored the local sign-in.
- **macOS Seatbelt blocked the Claude Code keychain lookup.** Omega's outer `confineShell: 'required'`
  caused Claude Code inside the worker to report that the Claude plan was unavailable. We disabled the
  outer Omega confinement for the CLI process and kept Tirion's own required shell sandbox for every
  repository command, documenting the trade-off.
- **Tirion session storage must be writable outside the target repository.** The worker failed with
  `Operation not permitted` until the journal session directory was added to Omega's writable paths.
- **The stdout result preview truncated real `result-json` output.** Omega's `previewChars: 16_000`
  cut off a long final answer, so the wrapper initially rejected a successful repair. Reading Tirion's
  `--result-file` output fixed it, with a bounded fallback to stdout.
- **Tirion's `result-json` outcome is an object, not a string.** It emits
  `"outcome": {"status": "completed"}`; our first schema only accepted a string. Accepting both forms
  fixed a false failure.
- **The triage model sometimes returned JSON-encoded `NO_ACTION`.** Accepting both plain and quoted
  `NO_ACTION` responses prevented an honest empty SonarQube snapshot from being treated as an invalid
  work order.
- **One watch shift hit a transient SonarQube issues request failure.** The watcher recorded the
  failure, stayed alive, and completed the next shift. Reads are now retried.
- **Killing the supervisor leaves Tirion running.** After `kill -9` on our process, Tirion kept working
  and held its session. Resuming with `--session-id ... --resume-existing` then failed with "runs in
  another Tirion process". The message was clear, but we had to match its text to wait and try again. An
  exit code or a `--wait` option would make crash recovery much easier.
- **An uncommitted bug gets a green SonarQube pull request gate.** The scanner compares commits, so it
  reported nothing to check and passed. A warning when the working tree is dirty would have saved us
  from a gate that approves everything.
- **`fail-on-ask` ends a long run at the first refusal.** Tirion's floor protects `.env*`, which includes
  `.env.example`. A 32-minute session stopped there with its tests unwritten. Denying that one call and
  carrying on would suit unattended work better.
- **Omega keeps the interrupted attempt in the step list after a resume.** Taking the first record for a
  step reported a recovered shift as failed. The docs could say to use the last one.
- **SonarCloud Automatic Analysis had to be disabled for the manual coverage-aware scan.** The
  reproducible `pnpm test:coverage && pnpm sonar` flow keeps the quality gate meaningful, but it is an
  extra manual step compared with an automatically connected repository.

## What's missing

- A built-in way for Omega's subagent profile to pass an OS sandbox posture separately from provider
  credentials, especially for macOS keychain access.
- A way to surface independent verification command output directly in the morning report; the report
  currently cites the Proofrail run id and status but not the command output.
- Native pull-request creation and remote approval flow. Proofrail intentionally stops at a local
  draft bundle and human decision.
- Execution-based verification of Linux `bwrap` confinement; macOS `sandbox-exec` is exercised here,
  while Linux is structurally tested only.

## Prompting notes

- Telling Tirion exactly which files it may touch, which commands to run, and not to commit kept the
  headless sessions narrow and reviewable.
- `--verbose` was useful for seeing tool activity in a recording, while `--quiet` is better for machine
  callers that only need stdout.
