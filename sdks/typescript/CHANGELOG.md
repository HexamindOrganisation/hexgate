# Changelog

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
