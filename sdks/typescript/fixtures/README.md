# Parity fixtures

Each directory holds a policy compiled and signed by the **Python SDK** at the
root of this repository (`generated_by` in each `expected.json` records the
version) and the decisions that SDK makes on a list of cases. The
TypeScript tests replay the same cases and must produce the same decisions.

| File | Produced by |
|---|---|
| `policy.yaml` | hand-written (`refund_order` is copied from the hexgate README) |
| `policy.rego`, `policy.wasm`, `policy.bundle.json` | `hexgate policy build` |
| `policy.bundle.json.sig` | `hexgate policy build --sign-key` (raw 64-byte Ed25519 signature) |
| `cases.json` | hand-written inputs: roles, tool, args, optional ctx and run |
| `expected.json` | `scripts/record_expected.py`: per-role raw OPA result and verdict, combined verdict, deciding role, and the pydantic engine's outcome |

`keys/test.public` is the base64url Ed25519 public key that verifies every
bundle here. The private key is never committed; `pnpm fixtures` creates a new
one when it is missing and re-signs everything.

Regenerate with `pnpm fixtures` (needs `uv` and `opa`; the script runs the
repository's Python SDK through `uv run`).

The policies:

- `refund_order`: the hexgate README example, and the v0 success criterion.
- `multi_role`: mixins, inheritance, constants, approvals, an explicit
  `default` role, and constraints on `role`, `tool`, `ctx.*` and `run.*`,
  evaluated for several roles at once.
- `constraints`: the constraint DSL, one tool per feature, with the cases
  ported from hexgate's `tests/security/test_engine_parity.py`.

`wasm_edge/builtin.wasm` is compiled by `opa build` from `builtin.rego`, a
policy that calls `time.now_ns`, a builtin OPA leaves to the host. Both SDKs
must refuse to evaluate it.

Regenerating is deterministic: with the same key, `pnpm fixtures` rewrites
identical files.

## Notes from refund_order

- The README policy has no `default` role, so a call with no role or an
  unknown role falls back to the alphabetically first role (`billing`), as
  `load_policy_set_from_dict` documents. Both Python engines agree.
- A denial with no matching rule names its role in the reason, so two such
  denials are not collapsed by `_merge_denials`.

## Known divergences

The TypeScript SDK runs the same compiled wasm as the Python SDK's production
engine, so it matches that engine. Cases flagged in `cases.json`:

- `known_engine_divergence`: the two **Python** engines disagree, an open
  hexgate issue. The TS SDK follows the WASM engine.
  - hexgate#423: `every()` and `any()` over an object iterate its values on
    WASM (allow) instead of failing closed (pydantic denies).
  - hexgate#424 is fixed on `main` (#356: `$` in `matches()` is end-of-text on
    both engines). Its case stays as a regression test, without the flag.
- `ts_refuses`: Python decides the case, but the TS SDK cannot read the input
  faithfully, so it refuses to decide (`WasmEvalError`) rather than guess.
  - Integers beyond 2^53 - 1: JavaScript numbers are doubles, so
    9007199254740993 is read as 9007199254740992 before the SDK sees it, and
    a comparison between two such values could flip from deny to allow.

The tests check these notes stay accurate: an engine divergence that
disappears fails the build until its note is removed.
