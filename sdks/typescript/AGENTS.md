# Hexgate TypeScript SDK — Agent Instructions

Adds to the root `AGENTS.md`; it does not replace it.

## Tech Stack

- TypeScript, ESM + CJS builds, two entry points: `@hexgate/sdk` (portable) and `@hexgate/sdk/node` (disk loaders). No runtime dependencies.
- pnpm (version pinned in `packageManager`), tsup, vitest, Biome.
- The policy runs as OPA WASM (ABI v1) on the runtime's native `WebAssembly`; hashes and signatures use Web Crypto (`globalThis.crypto.subtle`).

## Commands

Run from `sdks/typescript/`:

- `pnpm check` (or `make sdk-typescript-check` from the root): typecheck, lint, tests, build, then a smoke test of `dist/`. Run it after any change here.
- `pnpm fixtures`: rebuild the parity fixtures with the Python SDK at the repo root (needs `uv` and `opa`).

## Parity (CRITICAL)

- This SDK must decide exactly as the Python SDK: same outcome, same reason string byte for byte, same violations, same deciding role.
- Never edit `fixtures/*/expected.json` or `test/data/*.json` by hand: they are recorded from the Python SDK by `pnpm fixtures`.
- A change to the Python decision path (`hexgate/` verdicts, role union, bundle verification) may need the matching change here, then `pnpm fixtures` and `pnpm check`.
- Fail closed: a bundle that fails verification, or an input JavaScript cannot represent exactly, is refused, never evaluated.

## Layout

```text
src/        SDK source (bundle, signing, wasm driver, verdicts, role union, platform client)
test/       vitest suites; parity-*.test.ts replay the recorded fixtures
fixtures/   policies compiled and signed by the Python SDK, with recorded decisions
scripts/    fixture generation (bash + Python recorders)
```

## Rules

- Portability: no `node:*` import and no Node global (`Buffer`, `process`) outside `src/node.ts`; `test/portability.test.ts` enforces it.
- After a Python release, `test/smoke.test.ts` fails until `pnpm fixtures` is run and `HEXGATE_PYTHON_REFERENCE` matches `pyproject.toml`.

- Never commit `fixtures/keys/test.private` (ignored by `*.private`).
- Public API names are camelCase; the platform payload keeps its snake_case field names.
