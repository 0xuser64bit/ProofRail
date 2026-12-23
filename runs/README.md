# Night Shift run evidence

Each live shift writes to `runs/<shiftId>/`:

- `events.jsonl` — timestamped Omega workflow and checkpoint events.
- `morning-report.md` — the agent-written, evidence-bounded handoff.
- `summary.json` — machine-readable outcome and related Proofrail run id.

`runs/watch.jsonl` records watcher starts, completed/failed shifts, heartbeats, and shutdowns. It holds
the unattended run of more than six hours; check it with `node scripts/verify-watch-evidence.mjs`.
`runs/watch-2026-12-22.jsonl` is the log of the watcher from the evening before. `night-report.html` and
`night-report.md` summarise `watch.jsonl`.

`gate-run-2026-12-23/` is a separate recorded run of `nightshift start`, with a person present. It took
under three minutes and is not part of the six-hour log. The target was a copy of
`examples/nightshift-sample-target`, which contains one known issue. The process was killed during the
repair and started again. `watch.jsonl` shows the recovery and the gate verdict, and the `_gate` folder
holds the commit that SonarQube analysed. The files are unedited, so they name the folder they were
written in (`demo-runs`). The shift's own report was written before the gate ran, so it says that no
candidate analysis was supplied yet.

Do not edit, synthesize, backdate, or stage logs. Review logs for private paths or sensitive content
before committing them.

Checkpoints, original inputs, tool journals, worker sessions, and memory files stay local because they
can contain sensitive operational context. `shift_demo_*` directories are ignored: the keyless crash
demo is reproducible test evidence, not unattended-run evidence.
