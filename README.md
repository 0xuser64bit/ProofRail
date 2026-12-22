# Proofrail

Proofrail is a local-first CI repair verification and test-integrity control plane. It records a
trusted baseline, compares a candidate against it, runs the verification command in required
sandbox confinement, and binds the results to the exact inputs. A person must explicitly approve a
run before Proofrail generates a local draft handoff bundle.

**Current status: v0.2.0 local control plane + Night Shift integration.** The CLI, dashboard, SQLite
workflow, integrity analyzer, sandboxed verifier, human decisions, and idempotent draft-bundle outbox
are implemented. A two-agent Omega workflow now reads SonarQube, supervises Tirion repairs, saves
crash-safe checkpoints and timestamped logs, and writes morning reports. GitHub automation and remote
pull requests remain intentionally out of scope.

## Why Proofrail?

A repair agent can make a build pass by changing the tests instead of fixing the product. Proofrail
makes that trade-off visible and keeps verification independent of the worker's claims:

- fingerprints tests, fixtures, test configuration, CI workflows, quality gates, and build manifests;
- detects deleted or modified tests, removed cases, added skip/focus directives, reduced assertion
  counts, and protected configuration changes;
- executes untrusted verification commands without inherited secrets or network access;
- recovers durable runs with leases, fencing tokens, cancellation, and crash recovery;
- requires human review and never approves, opens, or merges a pull request.

## Architecture flow

```text
trusted git baseline
        |
        v
candidate snapshot -> deterministic integrity analysis
        |                         |
        +------------+------------+
                     v
        sandboxed verification command
                     |
                     v
       hashed per-attempt evidence -> human decision
                     |
                     v
       local draft bundle after explicit approval
```

The TypeScript modules separate domain logic, SQLite storage, sandbox execution, durable workflows,
HTTP/SSE serving, and the framework-free dashboard. See the
[architecture overview](docs/architecture/overview.md) for module boundaries and API details.

## Requirements

- Node.js **26.15 or newer, but earlier than 27** (`.nvmrc` pins 26.15.0).
- pnpm **12.29.0** (pinned by `package.json`).
- Git with a configured author identity.
- For verification: macOS `sandbox-exec` or Linux `bubblewrap` (`bwrap`). Missing confinement fails
  closed; there is no unsandboxed fallback.
- No credentials or paid services are needed for the local control plane or keyless demo. Live agent
  runs need an authorized Omega model, a configured Tirion provider, and SonarQube project access.

## Quick start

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

| Command                                                                          | Purpose                                                     |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `proofrail serve [--host h] [--port p] [--store dir]`                            | Start the dashboard, API, SSE stream, and run processor.    |
| `proofrail doctor [--json]`                                                      | Check configuration, store, Git, and sandbox readiness.     |
| `proofrail repo add <path>` / `repo list`                                        | Register or list local repositories.                        |
| `proofrail baseline capture --repo <path> [--ref HEAD]`                          | Capture an immutable trusted baseline.                      |
| `proofrail verify --repo <path> --command <cmd> [--candidate working-tree\|ref]` | Analyze and independently verify a candidate.               |
| `proofrail runs list` / `runs show <id>`                                         | Inspect runs and their evidence.                            |
| `proofrail review <runId> --decision approve\|reject --reviewer <name>`          | Record an append-only human decision.                       |
| `proofrail promote <runId>`                                                      | Idempotently generate an approved run's local draft bundle. |
| `proofrail nightshift run --repo <path> --command <cmd>`                         | Run the live Omega + Tirion + SonarQube repair workflow.    |
| `proofrail nightshift watch ... --interval <seconds>`                            | Run sequential unattended shifts with heartbeat logs.       |
| `proofrail nightshift demo`                                                      | Prove SIGKILL/resume keylessly; not six-hour evidence.      |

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

## Night Shift hackathon

Run the reproducible pull-the-plug proof:

```sh
pnpm nightshift:demo
```

It kills a real child during repair and verifies `fetch=1`, `triage=1`, `repair=2`, `verify=1`, and
`report=1`. Only the interrupted step repeats. Scripted demo output is clearly labeled and is not
unattended-run evidence.

For live setup, watch mode, resume commands, evidence layout, and the submission checklist, read
[docs/nightshift.md](docs/nightshift.md). `OMEGA_MODEL=claude-code:sonnet` reuses the local Claude
Code subscription sign-in without an API key; `ollama:<model>` is supported as a local alternative. The workflow reads the current SonarQube project gate; it does
**not** claim that an uncommitted candidate passed a fresh SonarQube analysis.

The repository is public, SonarQube Cloud project `0xuser64bit_ProofRail` is connected, and the
unchanged gate passes on `main` with real coverage. A real live Night Shift has completed against
SonarQube and the local Claude Code model route; when the project has zero open issues it correctly
ends as `no_action` rather than inventing a repair. Earlier control-plane development used
Claude Code/OpenCode; this integration session used OpenCode. Tirion 0.5.0.983 completed a real
headless review through the existing Claude Pro route (subscription-covered, no approval bypass).

The owner must still complete a genuine continuous six-hour live watch, record a video of at most three
minutes, and submit the feedback form.

## Known limitations

- Linux `bwrap` invocation is structurally tested but still needs execution-based verification on a
  Linux host. Sandboxes do not enforce strict CPU, memory, or disk quotas.
- Git-ref candidates do not include installed dependencies; working-tree snapshots copy only root
  `node_modules`. Submodule contents are not materialized.
- Test parsing uses deterministic heuristics; every modified existing test file still needs review.
- The local server has no authentication or TLS and should remain on loopback.
- Browser coverage is Chromium-only. Draft bundles are local files, not remote pull requests.

## License

Proofrail is available under the [MIT License](LICENSE).
