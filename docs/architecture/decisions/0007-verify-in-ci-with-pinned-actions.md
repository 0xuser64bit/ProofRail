# ADR-0007: Verify every change in GitHub Actions with SHA-pinned, least-privilege automation

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

- The foundation must have automated verification that does not depend on a developer's local machine, while keeping the workflow simple to review and maintain.
- GitHub's secure-use guidance recommends least-privilege `GITHUB_TOKEN` permissions (`contents: read` for build/test jobs), pinning third-party actions to full-length commit SHAs, avoiding privileged triggers that execute untrusted pull-request code, and using Dependabot to keep actions and dependencies current.
- pnpm's official CI guidance recommends `pnpm/setup` for GitHub Actions. It reads the pnpm pin from `packageManager`, can install Node.js from `.nvmrc`, runs the dependency install, supports store caching and can require a lockfile. That replaces the need for separate setup-node and pnpm actions for this single-runtime package.
- The verification commands already exist locally: `format:check`, `lint`, `typecheck`, `test` and `build`, composed by `pnpm check`. CI should run the same commands rather than a parallel definition of quality.
- The repository has no GitHub remote in the foundation environment, so the workflow can be validated syntactically and statically here, but its first real run must be confirmed after a human pushes it. No paid runners, third-party CI services, secrets or deployments are needed.

## Decision

- Add `.github/workflows/ci.yml` with one `Verify` job on GitHub-hosted `ubuntu-24.04`, triggered by pushes to `main` and `pull_request`, with a 10-minute timeout and concurrency cancellation for superseded runs of the same ref.
- Set top-level `permissions: contents: read`. Use no repository secrets, no write permissions, no `pull_request_target` or privileged `workflow_run` trigger, no self-hosted runner and no deployment/release step.
- Pin actions to verified full-length commit SHAs with version comments:
  - `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1) with `persist-credentials: false`;
  - `pnpm/setup@731dfb6463bbd11c11fd0ee11fe00ed0e36d48a1` (v3.2.0) with `cache: true`, `node-version-file: .nvmrc`, `require-lockfile: true`, and cache saves restricted to pushes to `main`.
- Run formatting check, lint, type-check, tests and production build as explicit steps so failures are obvious in the Actions log. `pnpm/setup` installs pnpm 12.29.0 from `packageManager`, Node 26.15.0 from `.nvmrc`, and dependencies from the frozen lockfile.
- Add `.github/dependabot.yml` with weekly grouped update pull requests for `github-actions` and `npm`, limited to five open PRs per ecosystem. Dependabot only proposes changes; humans review and merge them. Do not enable auto-merge.
- Add `tests/repository-ci.test.ts` to guard the security-relevant workflow contract (read-only permissions, pinned SHAs with version comments, `persist-credentials: false`, lockfile requirement, expected verification steps, no privileged triggers/secrets, Dependabot coverage).
- Future action updates must come through reviewed pull requests; verify that the new commit SHA belongs to the upstream repository before merging.

## Consequences

- **Positive:** every push and PR gets a reproducible verification run on an ephemeral hosted runner with no write token or secrets; separate steps produce clear logs; Dependabot keeps pins fresh without auto-merging; contract tests catch dangerous workflow drift.
- **Negative / trade-offs:** actions and the Node runtime must be downloaded/cached on each job; a new action update needs SHA verification and review; the workflow intentionally has no coverage upload, release or deploy features. The contract test parses text/regexes rather than simulating Actions, so the first real GitHub run and branch protection setup remain manual.
- **Limitations:** no remote exists during foundation work, so Actions execution is unverified until a human pushes. Local `pnpm check` and frozen-lockfile install cover the same commands. Branch protection requiring this check, secret scanning/push protection and repository-level Actions policy are GitHub settings to enable when the remote is created.

## References

- [ADR-0001: runtime and package manager](0001-single-package-node-26-pnpm.md)
- [GitHub Actions secure use reference](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHub workflow syntax: permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions)
- [pnpm continuous integration](https://pnpm.io/continuous-integration)
- [pnpm/setup](https://github.com/pnpm/setup)
- [actions/checkout v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1)
- [pnpm/setup v3.2.0](https://github.com/pnpm/setup/releases/tag/v3.2.0)
- [Tooling research](../../research/tooling.md)
