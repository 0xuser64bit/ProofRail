# ADR-0002: TypeScript 7 native compiler with a TypeScript 6 compatibility alias for type-aware linting

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

- **TypeScript 7.0.2** is the current stable compiler. It is the native Go port, delivers large build-time improvements, sets stricter defaults (`strict`, `rootDir`, explicit `types`) and no longer supports deprecated options such as `baseUrl` or `moduleResolution: node`.
- TypeScript 7.0 does **not** ship a programmatic compiler API; that is planned for TypeScript 7.1. Tools that import the compiler as a library cannot yet use 7.0.
- **typescript-eslint 8.76.0** officially supports TypeScript `>=4.8.4 <6.1.0` and still requires the TypeScript 6 API. It supports ESLint 10. Type-aware linting (`strictTypeChecked` + `stylisticTypeChecked`) is valuable for catching unsafe promises, loose types, unsafe assertions and async mistakes early.
- The TypeScript team documents a side-by-side transition: install TypeScript 6 for tools via a package alias and TypeScript 7 under another alias for the `tsc` binary. The published example uses the alias name `@typescript/native` for TS 7.
- **Observed in this repository:** naming the TS 7 alias `@typescript/native` caused a pnpm peer-dependency warning because typescript-eslint 8.76 declares a peer on `@typescript/native` for a future TypeScript 7.1 range, and the alias resolved to 7.0.2. Using a differently named alias still exposes the TS 7 `tsc` binary without that false warning.

## Decision

- Install TypeScript 7.0.2 under the package alias **`typescript-native`** (`"typescript-native": "npm:typescript@7.0.2"`). It provides the `tsc` binary used by `pnpm typecheck` (`tsc --noEmit`) and `pnpm build` (`tsc -p tsconfig.build.json`).
- Install the TypeScript 6 compatibility package under the alias **`typescript`** (`"typescript": "npm:@typescript/typescript6@6.0.2"`). It provides the compiler API used by typescript-eslint; its binary is `tsc6` and is not used for builds.
- Run type-aware ESLint with the TypeScript 6 API. Lint is a second, independent static analysis; CI runs both compilers' checks.
- Pin exact versions and document this as a **temporary transition**. Re-evaluate when TypeScript 7.1's compiler API is available and typescript-eslint supports it; replacing the split requires updating this ADR, research notes and dependency pins.
- Do not use TypeScript 7-only runtime/emission behavior that TypeScript 6 cannot parse or check. tsconfig uses `module`/`moduleResolution: NodeNext`, explicit `rootDir`, explicit `types: ["node"]`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions` and `rewriteRelativeImportExtensions`.

## Consequences

- **Positive:** fast native type-checking and builds with TS 7, while retaining strict type-aware linting on the currently supported compiler API. No `tsx`/transpiler dependency is needed because Node 26 strips erasable types natively.
- **Negative / trade-offs:** two TypeScript package versions in development dependencies; slightly larger installs. Lint and type-check can in principle disagree during the transition. The repository mitigates this by running both in `pnpm check` and CI, and by keeping source syntax conservative.
- **Operational:** `pnpm peers check` must stay clean; renaming the TS 7 alias back to `@typescript/native` before typescript-eslint supports 7.1 will reintroduce the peer warning. Do not attempt to force TS 7 into typescript-eslint with a non-supporting version.

## References

- [Announcing TypeScript 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)
- [@typescript/typescript6 on npm](https://www.npmjs.com/package/@typescript/typescript6)
- [typescript-eslint dependency versions](https://typescript-eslint.io/users/dependency-versions/)
- [typescript-eslint typed linting](https://typescript-eslint.io/getting-started/typed-linting/)
- [Node.js Modules: TypeScript](https://nodejs.org/api/typescript.html)
- [Tooling research](../../research/tooling.md)
