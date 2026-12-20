---
paths:
  - 'src/**/*.ts'
  - 'tests/**/*.ts'
  - 'vitest.config.ts'
  - '.claude/hooks/**/*.mjs'
---

# TypeScript and JavaScript rules

- Write ESM only. Relative imports in TypeScript and tests use explicit `.ts` extensions so Node's native type stripping can execute them; `tsc` rewrites these to `.js` when building `dist/`. Do not add path aliases, `tsx`, or bundlers.
- Import types with `import type` (or inline `type` specifier). Keep `verbatimModuleSyntax` and `erasableSyntaxOnly` satisfied: no `enum`, runtime `namespace`, parameter properties, decorators, `import =`, or `export =`. Use `as const` unions for finite values.
- TypeScript settings are strict (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`). Do not weaken flags to make code compile. `types: ["node"]` is explicit; add global type packages only with justification.
- Avoid `any`, double casts, non-null assertions (`!`) and `@ts-ignore`. Prefer `unknown` at untrusted boundaries and narrow with checks or Zod. A type assertion is acceptable only for facts the code has actually established (for example parsed `package.json` in a metadata test); validate external input at runtime instead.
- Give functions explicit return types (expressions and typed callbacks are exempt). Use `readonly` for configuration/data boundaries and small interfaces/types that describe behavior. Keep exports minimal; do not add abstractions for callers that do not exist.
- No `console.*`. Application code uses the injected Pino logger. The CLI edge may write explicit usage or configuration-error text to `process.stdout`/`process.stderr`.
- Handle promises: no floating promises; await or explicitly return them. Use `node:` prefixed imports for Node built-ins (`node:fs`, `node:child_process`, `node:url`).
- The compiler has a deliberate split: `tsc` runs TypeScript 7 via the `typescript-native` alias; ESLint/type-aware rules use the TypeScript 6 compatibility package aliased as `typescript`. Both run in `pnpm check`. Do not change aliases, add a second compiler, or force unsupported TypeScript versions into typescript-eslint without an ADR and clean `pnpm peers check`.
- JavaScript hook/config/script files use ESM, Node globals, `node:` imports, no `console`, no shell interpolation, and must pass the same lint command. Browser code under `src/ui/` uses ESM, browser globals, no `console`, no inline styles/scripts (strict CSP), escaped rendering through `html`/`raw`, and must keep `pnpm test:e2e` passing.
