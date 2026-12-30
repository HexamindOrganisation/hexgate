# Changelog

## Unreleased

### Added

- `HexgateClient`: the platform API on `fetch` (`getAgent` with conditional GETs, `getBans`,
  `getAgentUsage`, `readUserUsage`, the platform key from `/v1/.well-known/keys`), configured
  from `HEXGATE_API_KEY`, `HEXGATE_API_URL` and `HEXGATE_PUBLIC_KEY` by `fromEnv`. It does not
  verify the key's Biscuit signature yet.
- `PlatformPolicySource`: an agent's verified bundle kept current with ETags; `refresh` keeps
  the last verified bundle on failure. A platform response without a compiled bundle is refused.
- `HexgateApiError`, with the HTTP `status`.
- `PolicyBundle.fromFiles`: a full `hexgate policy build` output held in memory.
- `pnpm check` smoke-tests the built ESM and CommonJS entry points.

### Changed

- The core no longer imports Node modules. Hashes and Ed25519 signatures use the Web Crypto
  API, so `@hexgate/sdk` runs on Node 20+, Deno, Bun and browsers.
- Loading from disk moved to the `@hexgate/sdk/node` entry point: `loadLocalBundle`, and
  `loadBundleFromDisk` (was `PolicyBundle.fromDisk`).
- Web Crypto is asynchronous: `PolicyBundle.fromParts`, `verifySignature`, `verifyBytes`,
  `decodeAndVerifyPlatformBundle` and `WasmPolicy.fromBytesCached` now return promises.
  `verifyIntegrity` and the decisions stay synchronous.
- A bundle copies its bytes and hashes them once at load time.
- Parity fixtures re-recorded with hexgate 0.3.5 (no decision changed);
  `HEXGATE_PYTHON_REFERENCE` is now `"0.3.5"` and a test keeps it equal to the repository's
  `pyproject.toml`.

## 0.1.0 — 2026-12-16

First version: the Hexgate decision core, at parity with the Python SDK (hexgate 0.3.4).

### Added

- `PolicyBundle.fromDisk` and `PolicyBundle.fromParts`: load a `hexgate policy build`
  directory or the parts the platform serves.
- `verifyIntegrity` (sha256 of source, rego and wasm against the manifest) and
  `verifySignature` (Ed25519 over the exact manifest bytes).
- `loadLocalBundle` (integrity, then signature when a key is given) and
  `decodeAndVerifyPlatformBundle` (signature, then integrity), which refuse a failing bundle.
- `WasmPolicy`: OPA WASM ABI v1 driver on Node's native WebAssembly, refusing host builtins,
  unknown imports, ABI mismatches and inputs JavaScript cannot represent exactly.
- `PolicyBundle.evaluate` and `verdictFromRego`: one role, with the Python SDK's reasons.
- `resolveRoleSet`, `combineRoleVerdicts`, `mergeDenials` and `PolicyBundle.evaluateRoles`:
  the permissive union over a caller's roles.
- Parity fixtures and tests against decisions recorded with the Python SDK.
