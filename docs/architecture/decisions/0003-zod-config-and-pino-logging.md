# ADR-0003: Fail-fast configuration with Zod and structured Pino logging

- **Status:** Accepted
- **Date:** 2026-12-17

> Note (2026-12-20): ADR-0008 adds product config variables; CLI commands log to stderr so `--json` stdout stays pure, while `serve` logs to stdout.

## Context

- The application shell needs predictable runtime configuration with defaults, explicit accepted values and safe failure behavior. Misconfiguration must stop execution with a clear message rather than silently falling back to unsafe defaults.
- Configuration errors are a common leak path: echoing raw values or whole environments can expose tokens. Even though the foundation's current variables are non-sensitive, the error contract should never echo supplied values.
- Coding agents and CI need machine-readable logs with stable context (service, version, environment). Human-readable unstructured `console` output is harder to filter, test and redact consistently.
- The foundation should avoid unnecessary configuration libraries and secrets infrastructure. No product secrets or paid services exist yet.

## Decision

- Validate environment configuration at the process boundary using **Zod 4.6.7** inside `src/config/env.ts`. Parse only the explicitly declared keys (`PROOFRAIL_ENV`, `PROOFRAIL_LOG_LEVEL`), ignore unrelated environment variables, and apply defaults only in schema/code.
- Throw a dedicated `ConfigurationError` carrying structured issues. Its message lists the offending variable name and schema message; it never interpolates the supplied value. The CLI writes this message to stderr and exits `1` without starting the application.
- Do not auto-load `.env` files in application code or npm scripts. Provide a non-secret `.env.example`; developers can export variables or use Node's `--env-file=.env` explicitly.
- Use **Pino 10.4.0** for structured single-line JSON logs to stdout. Configure:
  - base fields `service`, `version`, `environment`;
  - ISO timestamps and string level labels;
  - explicit redaction paths for common secret field names at top level and one nested level plus request authorization/cookie headers;
  - injectable destination stream for tests.
- Inject the logger into `createApplication({ logger })` rather than reading globals inside application logic. Future modules should accept dependencies explicitly and keep process/environment concerns at the composition root.
- Treat redaction as defense in depth only. Secrets must not be logged, placed in error messages, committed or loaded into untrusted workers.

## Consequences

- **Positive:** invalid configuration fails fast, deterministically and without leaking values; tests can assert exact stderr behavior without touching the ambient process environment. Logs are parseable JSON with consistent context for future CI and orchestration correlation.
- **Negative / trade-offs:** Zod and Pino add runtime dependencies (both small and widely used). Adding a new configuration variable requires updating the schema, tests, `.env.example` and documentation, which is intentional friction.
- **Security:** Pino redaction patterns cover named fields, not arbitrary secret shapes embedded in messages or serialized blobs. Structured redaction is not a substitute for data minimization. Future secret-bearing configuration needs a dedicated design (validation without value echo, redaction review, threat-model update).
- **Operational:** JSON is the canonical log format; pretty-printing is intentionally not part of the foundation. Logs go to stdout; configuration/usage errors go to stderr.

## References

- [Zod documentation](https://zod.dev/)
- [Pino documentation](https://getpino.io/)
- [Node.js `--env-file` option](https://nodejs.org/api/cli.html#--env-fileconfig)
- [Architecture overview](../overview.md)
