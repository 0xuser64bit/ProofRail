# Proofrail QA Report

- **Date:** 2026-12-20
- **Scope:** Local control-plane slice v0.2.0 (CLI, HTTP API, SSE, web dashboard, SQLite store, deterministic integrity engine, sandboxed verification runner, human approvals, idempotent draft-bundle promotion, CI/repository contracts)
- **Baseline commit before QA:** `4382044`
- **Final QA code/docs commit:** `2736e87` plus this report
- **Environment:** macOS Darwin 27.0.0 arm64, Node `v26.15.0`, pnpm `12.29.0`, git `2.54.0`, `/usr/bin/sandbox-exec` available; Chromium Playwright browser available

## 1. Executive summary

The local control-plane slice was exercised through its real CLI, HTTP API, SSE stream, SQLite store,
integrity engine, sandbox runner, promotion pipeline, and Chromium browser UI. The existing suite
started green (173 Vitest tests, 12 Playwright tests), and adversarial testing uncovered **real
integrity, isolation, concurrency, and workflow defects**, including multiple ways a repair could
silently weaken tests or manufacture a passing verification, a host-file snapshot escape via a
symlinked parent directory, a promotion patch that could drift from the verified candidate, and a
verification timeout that could hang indefinitely on a detached descendant.

All discovered defects were reproduced before fixing, fixed with targeted changes, and covered by
regression tests. Final local gates passed:

- `pnpm check`: format check, ESLint (zero warnings), TypeScript typecheck (app/tests + e2e), Vitest
  **15 files / 219 tests passed**, production build, and `smoke:build` passed.
- `pnpm test:e2e`: Playwright **13 tests passed** (Chromium; includes Axe light/dark/dialog scans,
  mobile viewport, focus/live-refresh, SSE reconnect, approval/promotion, advisory findings, and
  baseline-preselection flows).
- `git status` was clean after final commits.

**Release readiness:** Ready for the documented **local, single-host, loopback-trust** control-plane
slice after the fixes in this report, with the residual limitations in section 8 explicitly accepted.
It is **not** ready for Linux reliance without executing the `bwrap` path on a Linux host, for
non-loopback exposure without adding authentication/TLS/rate limiting, or for any external
integration (Omega/Tirion/GitHub/SonarQube/Vortex), which remains unimplemented by design.

## 2. Architecture and testing scope

Proofrail is a single private ESM TypeScript package (`pino`, `zod`; Vitest/Playwright/ESLint/Prettier
as dev tooling) with these trust-relevant layers:

- **Edge/composition:** `src/main.ts` → `src/cli.ts` (only process-env/stream edge), `src/runtime.ts`,
  `src/config/env.ts`, `src/logging/logger.ts`.
- **Domain:** file classification/private exclusions (`files.ts`), git plumbing (`git.ts`), baseline
  manifests/snapshots (`manifest.ts`), test/package parsers (`test-parser.ts`), versioned policy
  (`policy.ts`), deterministic analyzer (`integrity.ts`), command suggestion (`repo-inspect.ts`).
- **Storage/workflow:** `node:sqlite` schema v2 + permissions (`database.ts`), typed store with
  leases/fencing/outbox/events (`store.ts`), durable run processor (`processor.ts`), idempotent
  promotion and draft artifacts (`promotion.ts`).
- **Verification:** sandbox detection/invocations (`sandbox.ts`) and bounded/redacted runner
  (`runner.ts`).
- **HTTP/UI:** native `node:http` API, validation, ETag/compression, security headers, SSE, artifact
  digest checks (`server/`), framework-free CSP-safe dashboard (`ui/`).
- **Repository contracts:** Claude settings/hooks/reviewers, CI workflow/Dependabot pins,
  documentation contracts (`tests/claude-config.test.ts`, `tests/repository-ci.test.ts`).

Testing was derived from the product invariants (test integrity, quality-gate protection,
independent verification, recoverable/idempotent execution, untrusted-code isolation, secret
isolation, human approval, reproducible evidence) and from the actual routes/workflows rather than
only happy paths.

## 3. Feature-to-test coverage matrix

| Area / workflow                                                                                                                                                                        | Verification performed                                                                                                                                                                                                                                                  | Result / gaps                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI: usage/version/help, invalid config, unknown commands/options, doctor, repo add/list                                                                                               | Existing CLI integration tests + added command-specific `--help` without config, extra `runs show` arg rejection, store permission refusal                                                                                                                              | Verified; command help now works with invalid env.                                                                                                 |
| CLI: baseline capture → verify → review → promote, JSON purity, exit codes 0/3/1, auto-baseline, shared store with `serve`                                                             | Existing CLI integration tests, real macOS sandbox execution, signal/cancel and cross-process ownership paths                                                                                                                                                           | Verified.                                                                                                                                          |
| CLI: `serve` startup, static/API health, graceful SIGTERM, port-in-use failure                                                                                                         | Existing CLI test + direct server listen-failure retry regression test                                                                                                                                                                                                  | Verified. Repeated SIGTERM during an in-flight shutdown is not separately stress-tested.                                                           |
| HTTP API: health/overview/policy, repos, baselines/files pagination/search, runs create/list/detail, cancel/retry/approval/promote, artifacts, methods/errors                          | Existing server tests (12) plus timeout validation, listen retry, approval note changes, artifact digest/path checks; manual probes for chunked body cap and Host/path checks                                                                                           | Verified; query-parameter malformed filter values in UI surface a validation error panel (low UX limitation).                                      |
| SSE: live events, replay by Last-Event-ID/query, cross-process polling, caps/dedupe/heartbeat                                                                                          | Existing server tests + browser live updates/reconnect/offline tests; code review of cap/prune/replay bounds                                                                                                                                                            | Verified; 64-client cap and >1,000-event pruning are not stress-tested.                                                                            |
| UI: overview, runs/filter/pagination, run detail, approval/rejection/retry/cancel, promotion/artifact preview, baselines/search/filter/pagination, repos dialogs, policy/health, theme | Playwright 13 tests, Axe WCAG/light-dark/dialog scans, mobile viewport, focus restoration, stale-response/dialog/cache tests, new advisory-finding and baseline-preselect tests                                                                                         | Verified in Chromium; Firefox/WebKit and visual regression not covered.                                                                            |
| Test integrity rules: deletion/modification/removal/skip/focus/assertion rules, protected configs/CI/gates/fixtures/manifests/package scripts                                          | Unit/integrity tests plus new regression tests for test-directory files, chained/conditional skips, package embedded config/execution fields, all scripts, build/test manifests, added quality gates/CI workflows, workspace/task-runner configs, private-file examples | Verified; parser rules remain documented heuristics.                                                                                               |
| Manifest/snapshot/git: deterministic capture, working tree/ref materialization, private exclusions, symlinks, deleted files, file-count cap                                            | Manifest tests + new symlink-parent rejection, private directory example ordering, 50k copy bound, gitlink limitation understood; real git fixtures                                                                                                                     | Verified on macOS; submodule materialization and nested monorepo `node_modules` remain limitations.                                                |
| Verification runner: sanitized env, network/home/write denial, output caps/redaction, timeout/cancel, fail-closed absence, bwrap structure                                             | Real `sandbox-exec` tests, denied-path probes, new detached-descendant timeout/cancel regression, expanded redaction tests, structural bwrap test                                                                                                                       | Verified on macOS; Linux `bwrap` execution not run on this host.                                                                                   |
| Storage: CRUD, constraints, manifest digest/meta corruption fail-closed, leases/fencing, cancellation, recovery, outbox/artifacts, events                                              | Store tests + new stale-snapshot recovery races, same-owner renewal race, release-with-cancel, promotion expected-expiry race, store directory permission refusal; manual corrupt/file/nonexistent store probes                                                         | Verified; host-root tamper/encryption is out of scope and documented.                                                                              |
| Promotion: idempotency/concurrency, stale dead worker, patch private exclusions, working-tree drift, evidence/draft contents                                                           | Workflow tests + new drift fail-closed, classifier-derived patch excludes, concurrent startup non-blocking, lease renewal race; real CLI/API/E2E promotion flows                                                                                                        | Verified; stale worker suspended past lease expiry artifact-write race is mitigated by heartbeat/fencing but not a formal distributed stress test. |
| Security controls: CSP/security headers, same-origin/Host checks, body caps, XSS escaping, artifact digest/path containment, secret exclusions/redaction, dependency pins              | Server/CLI/unit/E2E tests plus code review and probes; no `pnpm audit`/network vulnerability scan was run (hermetic environment)                                                                                                                                        | Verified locally for tested vectors; supply-chain audit and non-loopback auth/TLS/rate limits remain gaps.                                         |
| Reliability: crash recovery, graceful stop, cancellation, concurrent claims, heartbeat, idempotent retries                                                                             | Store/workflow tests, CLI shared-store test, server SSE cross-process test, new race tests                                                                                                                                                                              | Verified for modeled local races; no multi-host/cluster or long soak test.                                                                         |
| Accessibility/UX: labels, dialogs, focus, skip link, reduced motion/mobile layout, errors/loading/empty states                                                                         | Existing Playwright + Axe scans (light/dark/dialog), mobile overflow test, focus/dialog/cache tests; new Enter-approval guard and rejection flow test                                                                                                                   | Verified in Chromium; screen-reader manual pass and other browsers not run.                                                                        |
| Performance: response caching/ETag/compression, pagination, UI bounded caches, output caps, copy concurrency                                                                           | Code review + existing browser/server measurements and caps; no formal load benchmark or memory soak                                                                                                                                                                    | Not formally load-tested; bounded limits verified in tests (32 KB streams, 64 KB body, 50k files, 2 MB patch, SSE caps).                           |
| AI-specific behavior (prompt injection, model output/tool failure)                                                                                                                     | No model/agent execution exists in this slice; repository content is treated as untrusted data by deterministic rules and output redaction; no external API calls                                                                                                       | Not applicable to current slice; future worker integration requires the documented gates.                                                          |

## 4. Tests executed and actual results

| Command / probe                                                                                                                                         | Result                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial `pnpm check` (pre-fix baseline)                                                                                                                 | Passed: 14 Vitest files / 173 tests, build + smoke.                                                                                                                                                                                      |
| Initial `pnpm test:e2e` (pre-fix baseline)                                                                                                              | Passed: 12 Playwright tests.                                                                                                                                                                                                             |
| Adversarial probes (runner detached descendant, symlink-parent snapshot, recovery/promotion races, policy gaps, redaction, CLI/UI edges)                | Reproduced defects listed in section 5 before fixes (for example detached timeout probe exceeded 30s instead of 0.5s; symlink snapshot copied `HOST_SECRET`; `__tests__/math.ts` deletion auto-passed; promotion stole a renewed lease). |
| Final `pnpm check`                                                                                                                                      | Passed: Prettier check, ESLint zero warnings, TS 7 typecheck + e2e tsconfig, **15 Vitest files / 219 tests**, build, smoke-build.                                                                                                        |
| Final `pnpm test:e2e`                                                                                                                                   | Passed: **13 Playwright tests** (Chromium, including Axe scans and mobile viewport).                                                                                                                                                     |
| Focused regression tests after fixes                                                                                                                    | All passed: verification (11), files (incl. new cases), manifest, integrity (14), test-parser, repo-inspect (2), store (16), workflow (21), server (12), CLI integration (11), E2E (13).                                                 |
| Manual probes: chunked >64 KB request body, corrupt/file store paths, port-in-use failure, Host/path sandbox denial, rejection of findings without note | Observed expected fail-closed behavior (413, clear errors, retryable listen, denied host/temp reads, note-free rejection).                                                                                                               |

No tests were skipped or weakened to obtain green results; existing assertions were updated only to
reflect strengthened security behavior (for example test-directory files are now protected, and
newly added quality-gate/CI configs require approval).

## 5. Discovered defects, reproduction, root cause, and fixes

Severity reflects product impact under the documented local threat model.

### Critical

1. **Test-directory files were classified as unprotected source (silent test weakening/deletion)**
   - **Commit:** `b1b2c36` (`fix(integrity): protect test-directory files and common runner configs`)
   - **Repro:** Baseline `__tests__/math.ts` (or `tests/helper.ts`), candidate deletes it; `classifyFile` returned `source`, so `analyzeIntegrity` produced no findings and `autoPassed: true`.
   - **Root cause:** `TEST_DIRECTORIES` branch returned `classifyCodeExtension(base)` (`source`) instead of classifying code under `tests/`, `__tests__/`, `spec/`, `e2e/` as tests.
   - **Fix:** Classify code files in test directories as `test`; expanded common JSON runner configs, Prettier, coverage (`.nycrc`/`.c8rc`), stylelint patterns; added deletion/weakening regression tests.

2. **Only a hardcoded subset of `package.json` scripts was protected**
   - **Commit:** `52eae3f` (`fix(integrity): protect every package.json script from silent changes`)
   - **Repro:** Baseline `{"scripts":{"test":"npm run unit","unit":"vitest run"}}`; candidate changes `unit` to `true`. `test` unchanged, `unit` was outside the regex subset, so only advisory `MANIFEST_CHANGED` was emitted and the run auto-passed.
   - **Root cause:** `verificationScripts()` selected only fixed script names; scripts can invoke other scripts.
   - **Fix:** Compare all package scripts as critical `TEST_SCRIPT_CHANGED`; added indirect-script regression test; policy version bumped.

3. **Build/test manifests were advisory, allowing direct verification bypass**
   - **Commits:** `8c355b4`, `ce461dd` (`fix(integrity): protect build and test manifests...`; `... workspace, task-runner, and Deno configuration`)
   - **Repro:** Baseline `Makefile` with `test: vitest run`; candidate changes target to `true` (or modifies `pyproject.toml` pytest options). Previously only low-severity advisory `MANIFEST_CHANGED`; now `TEST_CONFIG_CHANGED` critical/approval-required. Also protected additions/deletions and `package.json` deletion; added pnpm-workspace/bunfig/nx/turbo/lerna/justfile/GNUmakefile and Deno config.
   - **Root cause:** All non-`package.json` manifests fell through to advisory `MANIFEST_CHANGED`.
   - **Fix:** Explicit protected manifest set with changed/deleted/added findings; lockfiles remain advisory; added tests.

### High

4. **Symlink parent directory in a working tree leaked host files into snapshots/hashing**
   - **Commit:** `5fec4fc` (`fix(domain): reject symlinked snapshot parents and private-dir example files`)
   - **Repro:** Track `linked/secret.txt`, replace `linked` with a symlink to an outside directory containing `secret.txt` with `HOST_SECRET`; `copyWorkingTree`/`scanWorkspaceManifest` followed the parent symlink and read host content.
   - **Root cause:** Path safety checked lexical `..`/absolute paths and final symlink targets, but not symlinked ancestor directories.
   - **Fix:** Reject paths whose ancestors are symlinks in source, workspace, and materialized tree operations (`UNSAFE_PATH`); added manifest regression tests.

5. **Package embedded runner/coverage/execution configuration was advisory**
   - **Commits:** `900539f`, `2ece89e` (`fix(integrity): protect package.json runner config...`; `... package execution fields and added CI workflows`)
   - **Repro:** Change `package.json` `"jest": {"testMatch": []}` or `"type": "module"` → `"commonjs"`; previously only `MANIFEST_CHANGED` low/advisory. `jest`, `nyc`, `c8`, `eslintConfig`, `prettier`, `babel`, `ava`, `mocha`, `vitest`, and execution fields (`type`, `exports`, `imports`, `workspaces`, `overrides`, `packageManager`, etc.) are now protected config.
   - **Root cause:** Package parser stored only scripts; manifest comparison ignored other fields.
   - **Fix:** Added protected config extraction to package metadata schema (default `{}` for backward compatibility), `TEST_CONFIG_CHANGED` finding, tests; old baselines conservatively re-prompt until re-captured.

6. **Newly added quality-gate and CI workflow configurations did not require approval**
   - **Commits:** `900539f`, `2ece89e`
   - **Repro:** Candidate adds `codecov.yml`/`sonar-project.properties` or `.github/workflows/new.yml`; previously `QUALITY_GATE_ADDED`/`CI_WORKFLOW_ADDED` had `approvalRequired: false`, allowing a `passed` run without a note.
   - **Root cause:** Policy marked additions advisory despite invariant I2/CI protection.
   - **Fix:** Require approval for added quality-gate and CI configs; tests updated/added.

7. **Working-tree promotion regenerated the patch from the live tree, allowing post-verification drift**
   - **Commit:** `ead323a` (`fix(promotion): fail closed when working tree drifts from verified candidate`)
   - **Repro:** Approve a working-tree run, modify `src/math.ts` after verification, call promote; previously `candidate.patch` contained the new unverified change while evidence still referenced the verified candidate digest.
   - **Root cause:** Promotion only ran `git diff` at promotion time and never compared the current working-tree manifest digest to `run.candidateDigest`.
   - **Fix:** Re-scan candidate manifest digest before and after artifact generation; fail closed with `PROMOTION_FAILED` and failed outbox on drift; added restore-and-retry regression test.

8. **Verification timeout/cancellation could hang indefinitely when a detached descendant held stdio pipes**
   - **Commits:** `7e0aa57`, `414495f` (`fix(verification): bound timeout and cancellation...`; keep child error listener)
   - **Repro:** Verification command spawns a detached `node` child with inherited stdio that sleeps; timeout 0.5s did not settle (probe still running after 30s) because `close` waits for inherited pipes and the detached child escaped the process group kill.
   - **Root cause:** Runner settled only on Node `close`; no fallback after kill, and group kill does not reach a new session.
   - **Fix:** After kill, force-settle after a 250ms grace, destroy streams/unref child while preserving error handling; added timeout + cancellation regression test (settles <3s); documented residual that a detached macOS descendant may outlive the command.

9. **Recovery and promotion lease reclaim races stole live work**
   - **Commits:** `3a8e30e`, `5b1b6d7` (`fix(workflow): fence recovery and promotion lease reclaim races`; `fix(workflow): compare lease expiry when recovering from snapshots`)
   - **Repro:** Worker A scans a stale/dead lease; worker B recovers and claims the run; worker A's stale recovery sweep requeues the live run. Similarly promotion release used only owner, so a lease renewed after snapshot could be released/stolen; a same-owner run lease renewal changed only expiry and bypassed owner/token comparison.
   - **Root cause:** `recoverRuns({runIds})` did not compare expected lease state; `releasePromotionLease` did not compare observed expiry.
   - **Fix:** Recovery compares owner + token + expiry against the observed snapshot; promotion release requires expected owner + expiry; heartbeat renewal errors are caught/fenced; tests for both races.

### Medium

10. **Graceful release ignored a pending cancellation request**
    - **Commit:** `3a8e30e`
    - **Repro:** Running run with `requestCancel` then `releaseRun` returned `queued` with `cancelRequested: true` instead of cancelled; on graceful stop the cancellation was deferred to the next claim.
    - **Fix:** `releaseRun` finalizes cancelled when `cancel_requested` is set; emits `run.finished`; test added.

11. **Output redaction missed common credential shapes**
    - **Commit:** `3724e9f` (`fix(verification): redact basic auth, private keys, JWTs, and URL credentials`)
    - **Repro:** `sanitizeOutput` left Basic auth, `AWS_SECRET_ACCESS_KEY=...`, PEM private key blocks, URL passwords, and JWTs intact.
    - **Fix:** Added patterns and regression assertions; expanded secret-name assignment matching.

12. **Test parser missed chained/conditional skips and module-level pytest skips**
    - **Commit:** `f74b35f` (`fix(integrity): detect chained, conditional, and module-level test skips`)
    - **Repro:** `it.skipIf(true)`, `it.concurrent.skip`, `it.each(...).skip`, and `pytestmark = pytest.mark.skip(...)` parsed as zero skips; new skipped test files could evade `TEST_SKIP_DIRECTIVE_ADDED`.
    - **Fix:** Declaration-chain and call-chain directive parsing; bare pytest marker matching; tests for new-file skipIf path.

13. **Store opened an arbitrary existing directory by chmodding it to 0700**
    - **Commit:** `d0fa557` (`fix(storage): stop chmodding arbitrary existing store directories`)
    - **Repro:** Pointing `--store` at an existing 0755 directory (for example a project/shared directory) silently changed permissions.
    - **Fix:** Create new stores `0700`; refuse existing non-owner-only directories without mutating permissions; test added.

14. **Command suggestion followed symlinked/oversized/blocking `package.json` on the host**
    - **Commits:** `e62d74d`, `860dc05` (`fix(domain): bound working-tree copy count and avoid symlinked package.json reads`; `open package.json non-blocking`)
    - **Repro:** Symlinked `package.json` pointing outside repo was read; FIFO could block `GET /api/repos`/`repo list`; oversized file could be read into memory.
    - **Fix:** Open with `O_NOFOLLOW | O_NONBLOCK`, require regular file ≤512 KB; test with symlink, oversized file, and FIFO. Also enforce 50k file limit before copying.

15. **Approval-note semantics were inconsistent between server, UI, and docs**
    - **Commit:** `eedbde4` (`fix(review): require notes only when approving findings`)
    - **Repro:** Rejecting a run with findings without a note returned `NOTE_REQUIRED` even though UI only validated approvals; approving a passed run with advisory findings allowed an empty note despite docs requiring a note for findings.
    - **Fix:** Require a note only when approving any finding; allow note-free rejection; align API/CLI/UI text and tests; E2E test added (`0d50ca4`).

16. **Patch exclusions diverged from snapshot exclusions**
    - **Commit:** `c59b259` (`fix(promotion): derive patch excludes from private-file classifier`)
    - **Repro:** Glob excludes missed case variants and dropped `.env.example` from patches.
    - **Fix:** Enumerate changed paths and exclude exactly paths classified private/unsafe; test keeps `.env.example` and excludes modified `.npmrc`/sentinel.

17. **Verification-command suggestion and promotion batch startup could block**
    - **Commits:** `860dc05` (FIFO above), `023ccce` (`fix(promotion): avoid blocking startup on concurrently claimed outbox rows`)
    - **Repro:** Pending promotion claimed by another worker caused `processPendingPromotions` to wait up to 15s during startup; now batch recovery uses zero wait while explicit promote keeps interactive wait; test added.

### Low

18. **Private-file exclusions missed example files inside private directories and additional credential paths**
    - **Commits:** `5fec4fc`, `729c7aa`
    - **Repro:** `.ssh/.env.example` was treated as non-private; added `.gnupg`, `.docker`, `.pgpass` exclusions and tests.

19. **Server `listen` could not be retried after bind failure**
    - **Commit:** `f675113`
    - **Repro:** EADDRINUSE left `httpServer` non-null so retry failed with “Server is already listening”.
    - **Fix:** Reset state on bind error; server test added.

20. **CLI accepted extra `runs show` arguments; command `--help` required valid config**
    - **Commit:** `4d70dd4`
    - **Repro:** `runs show <id> extra` ignored `extra`; `verify --help` with invalid `PROOFRAIL_ENV` exited 1.
    - **Fix:** Reject extra positional args; print command usage for `command --help`/`-h` before config load; CLI tests added.

21. **JSON API coerced booleans/arrays into timeout seconds**
    - **Commit:** `007cae4`
    - **Repro:** `verifyTimeoutSeconds: true` became 1 and was accepted.
    - **Fix:** Require actual JSON number for create-run timeout; server test added.

22. **UI implicit Enter approval, baseline preselect, >100-baseline fallback, and wording bugs**
    - **Commits:** `d48b046`, `e446be4`
    - **Repro:** Enter in reviewer input could submit approval; verifying from an older baseline page selected the newest baseline (and failed when >100 baselines excluded preset); passed banner claimed no findings when advisory findings existed; cancelled retry hint was inverted; textarea had leading newline.
    - **Fix:** Guard Enter in approval inputs; preselect requested baseline with detail fallback; accurate advisory wording; newline fix; E2E tests cover Enter guard, advisory wording, and >100 baseline fallback.

23. **Documentation claimed bwrap structural coverage that did not exist**
    - **Commit:** `1a08e5d`
    - **Fix:** Added structural invocation test (namespaces, binds, chroot/chdir, cleared env, sanitized HOME, command tail) without claiming Linux execution.

## 6. Security, accessibility, performance, and reliability findings

### Security

- **Fixed:** test-classification bypasses, script/embedded-config/manifest advisory bypasses, symlink-parent host-file read, promotion drift, private-file asymmetry (examples/case variants/extra credential dirs), incomplete output redaction, existing-store chmod, symlink/FIFO package reads, JSON coercion validation, implicit UI approval.
- **Verified controls:** strict Zod API validation; 64 KB body cap (including chunked probe); same-origin + `Sec-Fetch-Site` checks; loopback Host/port validation; strict CSP/no inline assets; security headers; artifact digest re-verification/path containment; SQL parameterization/LIKE escaping; parameterized git arguments with safe ref validation and `--no-ext-diff`/`--no-textconv`; private/secret exclusions symmetric across baseline/candidate/patch; macOS sandbox denies network, home/temp reads, and outside writes; sanitized environment; no external services/credentials.
- **Residual security risks:** no authentication/TLS/rate limiting if bound non-loopback (local trust model); SQLite/store is permission-protected, not encrypted/tamper-evident against host root; draft markdown can include untrusted repository text (served `text/plain`, view in sanitizing renderer); detached macOS descendant may outlive timeout/cancel; Linux `bwrap` not executed on this host; no network dependency audit (`pnpm audit`) was run.

### Accessibility

- Axe scans passed in light/dark themes and open modal dialogs for WCAG 2 A/AA, 2.1 AA and best-practice tags.
- Keyboard/focus behavior verified: skip link, dialog focus trap/restore, Escape close, focus preservation across live refresh, Enter no longer implicitly approves, form error focus, mobile viewport no horizontal overflow.
- Not covered: manual screen-reader pass, Firefox/WebKit, formal contrast audit beyond Axe.

### Performance

- Verified bounded response caching (100 entries), ETag/304, Brotli/gzip, pagination, 32 KB stream caps, 50k file guard, 2 MB patch cap, copy concurrency (16 workers), SSE client/buffer caps, and 64 KB request cap.
- Not covered: formal load/stress benchmark, long soak/memory profiling, multi-client SSE stress (64-client cap not saturated), very large repository runtime/disk behavior.

### Reliability

- Fixed timeout/cancel hang, recovery/promotion lease races, graceful cancellation loss, startup blocking on concurrent promotions, listen retry, store permission side effect, and promotion drift.
- Verified crash recovery (dead PID/expired lease), fencing tokens, cancellation from another process, cross-process store events, graceful stop/requeue, idempotent promotion, concurrent promote serialization, corrupt baseline/manifest fail-closed, artifact corruption detection.
- Residual: local single-host only; heartbeat/DB transient errors now fail closed but no chaos/soak suite; server shutdown during long in-flight requests uses a 1.5s force close (possible interrupted response during shutdown); no multi-host/cluster guarantees.

## 7. Remaining limitations, blockers, and risks

- **Not implemented by design:** Omega orchestration/model providers, Tirion/Claude worker execution, GitHub remote API/webhooks/PR automation, SonarQube/Vortex integration, paid services, external credentials. No placeholders were added.
- **Linux sandbox:** `bwrap` invocation is structurally unit-tested only; must be executed and denial-tested on a real Linux host before relying on Linux verification.
- **macOS detached descendants:** forced settlement bounds control-plane waiting, but a descendant that creates a new session can persist until exit; strict CPU/memory/disk quotas are not enforced.
- **Submodules/nested dependencies:** gitlinks are recorded in baselines but not materialized in candidate workspaces; nested monorepo `node_modules` are not copied; working-tree `node_modules` symlinks are preserved.
- **Heuristic parsers:** JS/TS/Python/Go/Rust/JVM test/assertion/skip parsing and file classification are deterministic heuristics; existing test modifications always require review, but new unparseable/oversized test files are not structurally parsed.
- **Local trust model:** loopback bind by default; non-loopback binding has no auth/TLS/rate limiting; store is permission-protected rather than encrypted or host-tamper-evident.
- **Browser/performance coverage:** Chromium-only E2E; no Firefox/WebKit, visual regression, formal load/stress, or long-duration soak tests.
- **Supply chain:** exact pins/SHA-pinned CI actions/lockfile exist; no live `pnpm audit`/network vulnerability scan was performed in this hermetic environment; remote GitHub Actions execution was not exercised (only repository contract tests).
- **Documentation/test environment:** Claude Code CLI live permissions/hooks were not exercised (consistent with prior documented limitation); contract tests validate structure.

## 8. Final release-readiness assessment

**Verdict: Conditionally ready for the local v0.2.0 control-plane slice.**

The implemented local slice now has evidence-backed, regression-covered behavior for its core claims:
trusted baselines, deterministic test-integrity detection (including previously unprotected test
directories, package scripts/config, and build/test manifests), required sandbox confinement with
fail-closed behavior and bounded timeout/cancellation, durable recoverable runs with fenced
recovery/cancellation, human approval with note-required approvals and note-free rejections,
digest-bound promotion that fails closed on working-tree drift, and a CSP-safe accessible dashboard.

Conditions/remaining work before broader claims:

1. Execute and denial-test the Linux `bwrap` path on a real Linux host before relying on Linux
   verification.
2. Accept/document the residual local trust model (no auth/TLS/rate limiting off-loopback) and
   host-root store tamper risk; add those controls only in a dedicated slice/ADR.
3. Run cross-browser, accessibility manual, load/soak, and dependency-audit checks in a networked CI
   environment as follow-up assurance; these were not available/executed here.
4. Keep external integrations unimplemented until their required ADR/threat-model gates are met.

All code changes are committed with regression tests; final local verification commands and results
are recorded in section 4.
