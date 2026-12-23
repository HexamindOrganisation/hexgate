# Hexgate TypeScript SDK

The decision core of Hexgate for JavaScript runtimes, runtime authorization for AI agents. It makes the
same decisions as the Python SDK at the root of this repository, from the same signed policy
bundles. Target package: `@hexgate/sdk` (not published yet).

**v0.1.0** covers the decision core:

1. load a policy bundle, from a `hexgate policy build` directory or from the parts the platform serves;
2. verify its Ed25519 signature and sha256 integrity, and refuse it on failure, with no fallback;
3. evaluate the compiled OPA WASM policy with the runtime's native WebAssembly;
4. combine per-role verdicts like the Python SDK: ALLOW > NEEDS_APPROVAL > DENY, merged denials.

No runtime dependencies. Two entry points:

- `@hexgate/sdk`: everything above except reading from disk. It imports no Node module: hashes
  and signatures use the Web Crypto API, so it runs on Node 20+, Deno, Bun and browsers.
- `@hexgate/sdk/node`: loads a `hexgate policy build` directory from disk.

Edge runtimes such as Vercel Edge and Cloudflare Workers refuse to compile WebAssembly from bytes
at runtime, so a bundle fetched from the platform cannot be evaluated there yet.

On Node, use 20.19.3 or later: older Node 20 releases still flag Ed25519 in Web Crypto as
experimental and print an `ExperimentalWarning` the first time a signature is checked.

## Usage

### A bundle built locally

```ts
import { readFile } from "node:fs/promises";
import { decodeKey } from "@hexgate/sdk";
import { loadLocalBundle } from "@hexgate/sdk/node";

// `hexgate policy build policy.yaml --sign-key keys/dev.private` writes
// policy.wasm, policy.bundle.json and policy.bundle.json.sig next to policy.yaml.
const bundle = await loadLocalBundle("./policy", {
  publicKey: decodeKey(await readFile("keys/dev.public", "utf8")),
});

const { verdict, decidingRole, evaluatedRoles } = bundle.evaluateRoles({
  roles: ["support", "billing"],
  tool: "refund_order",
  args: { amount: 400, currency: "USD" },
});
// verdict.outcome === "allow", decidingRole === "billing"
```

Without `publicKey`, only integrity is checked, as with `HEXGATE_LOCAL_POLICY` in the
Python SDK.

### An agent's policy from the platform

```ts
import { HexgateClient, PlatformPolicySource } from "@hexgate/sdk";

// HEXGATE_API_KEY, and optionally HEXGATE_API_URL and HEXGATE_PUBLIC_KEY.
// Without a public key, the platform's is fetched once from /v1/.well-known/keys.
const client = HexgateClient.fromEnv();
const policy = await PlatformPolicySource.load(client, "support-bot");

// At the start of each agent run: a conditional GET (If-None-Match). An unchanged
// policy answers 304 and keeps the same bundle; a new one is verified before use.
const bundle = await policy.refresh();
const { verdict } = bundle.evaluateRoles({ roles: ["support"], tool: "refund_order", args });
```

`load` and `fetch` reject on any failure. `refresh` keeps the last verified bundle when the
platform is unreachable or serves a bundle that fails verification, and reports the error to
`onRefreshError` (a `console.warn` by default), as the Python SDK keeps its previous policy. An
agent the platform could not compile into a signed bundle is refused: this SDK has no engine
for the raw `policy_yaml`.

`HexgateClient` also reads the project's bans (`getBans`) and usage counters (`getAgentUsage`,
`readUserUsage`), for the enforcer. Unlike the Python SDK, it does not verify the API key's
Biscuit signature before sending it: the platform verifies it on every call, and the bundles it
serves are still verified here.

### A bundle served by the platform, by hand

```ts
import { decodeAndVerifyPlatformBundle, decodeKey } from "@hexgate/sdk";

// `agent` is the platform's agent response: bundle_wasm_b64, bundle_manifest,
// bundle_signature_b64. The key is the platform key (HEXGATE_PUBLIC_KEY).
const bundle = await decodeAndVerifyPlatformBundle(
  agent,
  decodeKey(process.env.HEXGATE_PUBLIC_KEY!),
);
if (bundle === null) {
  // The platform served no compiled bundle.
}
```

The signature is checked first, then the wasm hash. Either failure rejects with a
`PolicySourceError`: a bad bundle is never used.

### Decisions

`evaluateRoles` returns the combined `verdict` (`outcome`, `reason`, `violations`,
`hint`, `failedConstraints`), the `decidingRole` that allowed or gated the call (`null`
when every role denied) and the `evaluatedRoles`. A caller with no roles gets the
`default` policy; more than 32 distinct roles are capped, and `onTruncate` reports it.

`attributes` feeds `ctx.*` constraints, `run` feeds `run.*`, and `usage` feeds
`agent_usage.*` and `user_usage.*`. A missing path fails closed, as in Python.

Lower-level pieces are exported too: `PolicyBundle.fromParts` (platform parts) and
`fromFiles` (every file of a build, already in memory), `verifyIntegrity`, the asynchronous
`verifySignature`, `PolicyBundle.evaluate` for one role, `WasmPolicy`, `resolveRoleSet` and
`combineRoleVerdicts`; `loadBundleFromDisk` in `@hexgate/sdk/node`. Loading a bundle copies and
hashes its bytes once, so what is verified is what is evaluated. Decisions stay synchronous.

## Parity with the Python SDK

The TS SDK runs the wasm the Python SDK runs in production, so decisions match by
construction. The tests check it anyway, against decisions recorded with the Python SDK
of this repository (see [`fixtures/`](fixtures/)):

- 3 compiled policies, 87 cases: the README `refund_order` example, a multi-role policy
  (mixins, constants, approvals, `ctx.*`, `run.*`), and the constraint DSL;
- per role and combined: outcome, reason (byte for byte), violations, deciding role;
- 16 role-union scenarios recorded from `combine_role_verdicts`, including the 4096-character
  bound on merged reasons;
- tampered bundles, edge cases of base64, BOM and CRLF, and a policy calling a host builtin,
  all handled as Python handles them.

`pnpm fixtures` rebuilds every bundle and re-records the decisions with the Python SDK.

### Known differences

- **hexgate#423.** The Python SDK's two engines disagree on `every()`/`any()` over an object.
  This SDK follows the WASM engine, which production uses. (hexgate#424, `matches()` with a
  trailing newline, is fixed on `main` and stays covered by a regression case.)
- **Numbers JavaScript cannot represent.** Integers beyond 2^53 - 1 (and so floats of that
  magnitude), BigInt, NaN and Infinity in the input make the decision fail with a
  `WasmEvalError`. Python would decide; JavaScript has already rounded the value.
- **Hardening.** The wasm module cache is keyed by the sha256 of the wasm bytes, not by the
  manifest's claimed hash, and the source yaml is read once at load time rather than again at
  verification.

## Not yet

The full `PolicyEnforcer` (context, approvals, audit, bans and usage gates, Biscuit facts),
framework adapters (Vercel AI SDK first) and npm publication.

## Development

```bash
pnpm install
pnpm check      # typecheck, lint, test, build
pnpm fixtures   # regenerate parity fixtures with the repo's Python SDK (needs uv and opa)
```

## License

MIT, like the rest of the repository.
