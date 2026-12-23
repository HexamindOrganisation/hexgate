/**
 * @hexgate/sdk — TypeScript port of the Hexgate decision core.
 *
 * Load a policy bundle, verify its signature and integrity, evaluate it,
 * and combine per-role verdicts like the Python SDK. This entry point
 * imports no Node module: it runs wherever Web Crypto and WebAssembly do.
 * Loading a bundle from disk is in `@hexgate/sdk/node`.
 */
export const HEXGATE_PYTHON_REFERENCE = "0.3.5";

export {
  type BundleFiles,
  type BundleParts,
  type EvaluateInput,
  type EvaluateRolesInput,
  PolicyBundle,
  type RolesDecision,
} from "./bundle.js";
export {
  type AgentPayload,
  type ApiKeyEnvelope,
  type ConditionalResponse,
  DEFAULT_API_URL,
  DEFAULT_REFRESH_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  type Env,
  HexgateClient,
  type HexgateClientOptions,
  parseApiKey,
} from "./client.js";
export {
  type CombinedVerdict,
  combineRoleVerdicts,
  MAX_REASON_CHARS,
  mergeDenials,
} from "./combine.js";
export { DEFAULT_ENTRYPOINT, DEFAULT_ROLE_NAME } from "./constants.js";
export {
  DecisionOutcome,
  isAllowed,
  makeVerdict,
  type Verdict,
  type VerdictInit,
} from "./decision.js";
export {
  BundleIntegrityError,
  BundleLoadError,
  BundleSignatureError,
  HexgateApiError,
  HexgateError,
  PolicySourceError,
  SignatureError,
} from "./errors.js";
export type { BundleManifest } from "./manifest.js";
export {
  PlatformPolicySource,
  type PlatformPolicySourceOptions,
} from "./platform.js";
export { verdictFromRego } from "./policy.js";
export {
  distinctRoles,
  MAX_EVALUATED_ROLES,
  type ResolveRoleSetOptions,
  resolveRoleSet,
} from "./roles.js";
export { decodeKey, encodeKey, verifyBytes } from "./signing.js";
export { decodeAndVerifyPlatformBundle, type PlatformBundlePayload } from "./source.js";
export {
  clearWasmPolicyCache,
  type DecideInput,
  type RegoVerdict,
  type UsageInputs,
  WasmEvalError,
  WasmPolicy,
} from "./wasm.js";
