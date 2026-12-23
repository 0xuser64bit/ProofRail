# Submission kit

Everything a person still has to do by hand, in order. Deadline: 23 December 2026, 11:59 PM IST.

## Demo video, three minutes or less

Record real runs only. Rule 9 disqualifies staged demos, so if a take fails, show the failure or
record again; do not edit two different runs together as if they were one.

| Time      | Show                                                                                                                           | Say                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0:00-0:15 | One open SonarQube issue on the sample target                                                                                  | "Small Sonar issues pile up. An agent can fix them at night, but can you trust it by morning?"                                                   |
| 0:15-0:40 | `tirion sessions list` in this repository, then one session's edits                                                            | "Tirion wrote these features. Here are its sessions."                                                                                            |
| 0:40-1:20 | The start command below: triage, Tirion repair, Proofrail verification, SonarQube candidate gate                               | "Omega's agents hand the change to Tirion. SonarQube analyses that exact change before it counts."                                               |
| 1:20-2:05 | Close the terminal while Tirion is working. Open a new one and run the same command. Show `watch.recovered` and the kept steps | "I pulled the plug. Same command, and it carries on from the repair. Finished steps do not rerun."                                               |
| 2:05-2:35 | `runs/night-report.html`                                                                                                       | "This is the morning report. It starts with what needs me, and it admits what went wrong."                                                       |
| 2:35-2:50 | The six-hour log check, then the SonarQube project page with the gate passing on `main`                                        | "Over six hours unattended, checked by a script. Three rounds failed when our usage limit ran out. The log says so, and the watcher kept going." |
| 2:50-3:00 | Repository README                                                                                                              | "Judges: the pull-the-plug test runs without any keys. One command."                                                                             |

Use a hard stop for the plug: close the terminal window, or `kill -9` the process.

Start command, from this repository. Always pass `--runs`: without it the demo writes into
`runs/watch.jsonl`, which is the six-hour evidence. The folder must be inside this repository.

```sh
SONAR_PROJECT_KEY=proofrail-sample-target node --env-file=.env src/main.ts nightshift start --repo ../proofrail-demo-target --command "node --test" --runs .proofrail/demo-runs --interval 1800
```

Pull the plug as soon as the terminal says `Tirion is fixing src/example.ts`, about 10 seconds in. That
repair can finish in 10 to 30 seconds, so be quick. From a second terminal:

```sh
pkill -9 -f "nightshift start"
```

Then run the start command again. The second half, including SonarQube, takes about a minute.
The report for the video is `.proofrail/demo-runs/night-report.html`.

To record again, run `git -C ../proofrail-demo-target checkout -- .` and pass a new `--runs` folder.

## Form fields

- Repository: <https://github.com/0xuser64bit/ProofRail>
- SonarQube Cloud: <https://sonarcloud.io/project/overview?id=0xuser64bit_ProofRail>
- Run log: `runs/watch.jsonl`
- Feedback form: copy from [feedback.md](feedback.md)

## Social posts

The keyboard prize needs a post on both X and LinkedIn, live before the deadline, with all three
sponsors tagged and the hackathon named. Attach a screenshot of the morning report or a short clip of
the pull-the-plug moment.

**X** (tag @SonarSource @FutureAGI_ @WeMakeDevs):

> I killed my AI agents in the middle of a job. They picked up from the same step.
>
> Proofrail: Omega agents read SonarQube issues at night, Tirion fixes one, and SonarQube checks that exact change before it reaches me.
>
> Built for the Night Shift hackathon by @WeMakeDevs @SonarSource @FutureAGI_

**LinkedIn** (tag Sonar, Future AGI and WeMakeDevs):

> An AI agent can turn a red build green by quietly weakening a test. That is the part of overnight agents I do not trust.
>
> For the Night Shift hackathon I built Proofrail. Omega agents pick one small SonarQube issue, Tirion writes the fix, Proofrail checks that no test was weakened, and SonarQube analyses that exact change. Then it stops and waits for a person.
>
> I also pulled the plug on it mid-repair. It carried on from the same step.
>
> The morning report starts with what needs me and has a section for what went wrong, even on a good night.

## Final checks

- [ ] Quality gate still passes on `main` after the last merge.
- [ ] `node scripts/verify-watch-evidence.mjs` prints `"ok": true`.
- [ ] The video is public or unlisted, three minutes or less, and shows both tools and the plug test.
- [ ] Repository is public with no secrets.
- [ ] Omega is starred on GitHub for the draw.
- [ ] Feedback form sent.
- [ ] Both post links added to the submission.
