/**
 * @hexgate/sdk — TypeScript port of the Hexgate decision core.
 *
 * v0 scope: load a policy bundle, verify its signature and integrity,
 * evaluate it in Node, and combine per-role verdicts like the Python SDK.
 */
export const HEXGATE_PYTHON_REFERENCE = "0.3.4";

export {
  type BundleParts,
  type EvaluateInput,
  type EvaluateRolesInput,
  PolicyBundle,
  type RolesDecision,
} from "./bundle.js";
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
  HexgateError,
  PolicySourceError,
  SignatureError,
} from "./errors.js";
export type { BundleManifest } from "./manifest.js";
export { verdictFromRego } from "./policy.js";
export {
  distinctRoles,
  MAX_EVALUATED_ROLES,
  type ResolveRoleSetOptions,
  resolveRoleSet,
} from "./roles.js";
export { decodeKey, encodeKey, verifyBytes } from "./signing.js";
export {
  decodeAndVerifyPlatformBundle,
  type LocalBundleOptions,
  loadLocalBundle,
  type PlatformBundlePayload,
} from "./source.js";
export {
  clearWasmPolicyCache,
  type DecideInput,
  type RegoVerdict,
  type UsageInputs,
  WasmEvalError,
  WasmPolicy,
} from "./wasm.js";
