# Contributing to Proofrail

Thank you for helping make CI repairs verifiable. Proofrail protects test integrity, independent
verification, secret isolation, recoverable execution, reproducible evidence, and human approval.
Keep those properties intact when proposing a change.

## Prerequisites

- Node.js 26.15 or newer in the 26.x line (`.nvmrc` pins 26.15.0).
- pnpm 12.29.0, as pinned in `package.json`.
- Git with a configured author identity.
- macOS `sandbox-exec` or Linux `bubblewrap` (`bwrap`) for real verification execution.

No credentials, paid services, or `.env` file are required for the current local control plane.
Install Chromium once for browser tests if it is not already cached:

```sh
pnpm exec playwright install chromium
```

## Set up and verify

```sh
pnpm install --frozen-lockfile
pnpm dev serve
pnpm check
pnpm test:e2e
```

`pnpm check` runs formatting checks, ESLint, TypeScript, Vitest, the production build, and the build
smoke test. `pnpm test:e2e` runs Playwright browser flows and Axe accessibility scans. Run both before
requesting review; if a check cannot run, report that limitation instead of claiming success.

Useful focused commands while iterating include:

```sh
pnpm exec vitest run src/domain
pnpm exec vitest run tests/cli.integration.test.ts
pnpm exec playwright test -g "runs verification"
pnpm exec tsc --noEmit
pnpm exec eslint path/to/file.ts
```

## Make a change

1. **Clarify scope.** Keep the change within the implemented local slice unless it deliberately adds
   an integration with an architecture decision record and threat-model update.
2. **Design consequential changes.** New dependencies, trust boundaries, persistence changes,
   external writes, authentication, or spend routes need an ADR and corresponding documentation.
3. **Test first.** Add a failing regression test for new behavior and cover invalid input,
   fail-closed paths, recovery races, and adversarial cases where relevant. Never skip, weaken, or
   delete trusted tests to obtain a passing result.
4. **Preserve module boundaries.** Configuration and logging are leaves; domain code does not depend
   on storage, server, or UI code; the CLI is the process boundary for environment and streams.
5. **Verify the result.** Run focused checks, then the full checks above. Inspect the final diff and
   record commands, outcomes, and remaining limitations honestly.

## Security and privacy requirements

- Never commit tokens, keys, cookies, environment files, secret-bearing fixtures, local store state,
  or generated run artifacts. The exceptions are the non-secret `.env.example` and genuine, reviewed
  Night Shift evidence under `runs/`.
- Never print secrets in logs, errors, tests, CI output, commits, or documentation. Configuration
  errors must identify the variable and expected shape without echoing its value.
- Keep private-file exclusions symmetric across baselines, candidate snapshots, and draft patches.
- Untrusted repository commands must run only inside required sandbox confinement. Missing
  confinement must fail closed; never add an unsandboxed fallback.
- Keep API input validation strict, SQL parameterized, and UI content CSP-compliant and accessible.
- Proofrail must not auto-approve or auto-merge. External side effects require idempotency and human
  approval boundaries.

Report security concerns privately to the maintainers rather than including secrets or exploitable
details in a public issue.

## Documentation

Update `README.md` when commands, setup, scope, or limitations change. Keep
`docs/architecture/overview.md` aligned with modules and runtime behavior, and update
`docs/security/threat-model.md` when threats or controls change. Record consequential decisions in
`docs/architecture/decisions/`; add a new ADR rather than silently rewriting an accepted decision.

## Commits and review

- Use Conventional Commits: `type(scope): imperative summary`.
- Keep each commit to one logical, verifiable change and stage explicit paths.
- Do not add AI co-author trailers or claim tool authorship.
- Do not use `--no-verify`, force-push, rewrite shared history, or bypass review controls.
- Ensure `git diff --cached --check` is clean and the staged diff contains only intended files.
- Pull requests require human review. Automation may prepare evidence but must not approve or merge
  its own changes.

By contributing, you agree that your contributions are licensed under the repository's MIT License.
