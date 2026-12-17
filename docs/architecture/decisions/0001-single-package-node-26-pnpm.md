# ADR-0001: Single-package TypeScript application on Node.js 26 LTS with pnpm

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Proofrail is starting from an empty repository. The foundation needs a simple, maintainable runtime and toolchain that supports future coding agents and long-running orchestration without imposing architecture before product requirements exist.

Constraints and research findings:

- Node.js **26.15.0 “Lithium”** is the current Active LTS line (LTS since 2026-10-28, end of life 2029-04-30) and includes the 2026-12-09 security fixes. Node 24.x and 22.x are Maintenance LTS.
- Node 26 executes erasable TypeScript directly (type stripping, stability 2). It ignores `tsconfig.json`, requires explicit file extensions in imports and does not support enums, namespaces with runtime code, parameter properties or decorators. The Node documentation recommends TypeScript >= 5.8 with `module: nodenext`, `rewriteRelativeImportExtensions`, `erasableSyntaxOnly` and `verbatimModuleSyntax`.
- pnpm **12.29.0** is the current pnpm line. It supports Node 26 and ships as a native executable; Corepack is no longer bundled with Node 25+. pnpm can pin and switch its own version through `packageManager`. Official pnpm CI guidance recommends `pnpm/setup` for GitHub Actions.
- Future subsystems (Omega orchestration, coding-worker integration, verification, evidence) may eventually justify separate packages, but splitting before those boundaries are proven would add workspace/tooling overhead and encourage placeholder abstractions.

## Decision

- Use a **single private ESM TypeScript package** named `proofrail`.
- Target **Node.js `>=26.15.0 <27`**; pin `.nvmrc` to `26.15.0`; enforce the engine range with `engine-strict=true` in `.npmrc`.
- Use **pnpm 12.29.0** through `"packageManager": "pnpm@12.29.0"` and commit `pnpm-lock.yaml`. Do not depend on Corepack.
- Run TypeScript sources directly with Node in development/tests (`node src/main.ts`) using erasable syntax and `.ts` relative import specifiers. Use `tsc` with explicit `rootDir: "src"` and `outDir: "dist"` for production JavaScript and source maps; `rewriteRelativeImportExtensions` emits `.js` imports.
- Keep the single-package structure until a concrete product boundary justifies extraction; that change requires a new ADR. Enforce module boundaries through folder structure, dependency direction, review and tests in the meantime.

## Consequences

- **Positive:** minimal tooling, fast installs, no workspace overhead, direct native TypeScript execution in development, a production build with source maps, and reproducible package-manager/runtime pinning for CI and local development.
- **Negative / trade-offs:** contributors need Node 26.15+ (the foundation machine was upgraded from 26.12.1 during implementation). Node's type stripping does not apply transforms, so `erasableSyntaxOnly` and `verbatimModuleSyntax` are mandatory; enums/parameter properties are disallowed. Any new runtime feature must be supported by Node 26 LTS. A future monorepo split, if needed, has migration cost.
- **Follow-up:** CI uses `.nvmrc` and the pnpm pin so the local and CI toolchains match. Revisit Node major versions when the next LTS line becomes Active LTS, not while 26 remains Active LTS.

## References

- [Node.js releases](https://nodejs.org/en/about/previous-releases)
- [Node.js 26.15.0 security release](https://nodejs.org/en/blog/release/v26.15.0)
- [Node.js Modules: TypeScript](https://nodejs.org/api/typescript.html)
- [pnpm installation](https://pnpm.io/installation)
- [pnpm continuous integration](https://pnpm.io/continuous-integration)
- [Tooling research](../../research/tooling.md)
