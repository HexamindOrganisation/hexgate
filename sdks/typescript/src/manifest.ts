import { decodeUtf8 } from "./encoding.js";

/**
 * The bundle manifest (`{stem}.bundle.json`), as written by
 * `hexgate policy build` and served by the platform. Field names follow the
 * wire format. Hashes are lowercase hex sha256.
 */
export interface BundleManifest {
  version?: number;
  source?: string;
  source_hash?: string | null;
  rego_hash?: string | null;
  wasm_hash?: string | null;
  agent_gating?: {
    admission?: boolean;
    reach?: boolean;
    reach_tool?: boolean;
    skills?: boolean;
  };
  [key: string]: unknown;
}

/**
 * Parse manifest bytes. Throws `Error` when they are not UTF-8 JSON holding
 * an object; callers wrap it in their own error type.
 */
export function parseManifest(bytes: Uint8Array): BundleManifest {
  const value: unknown = JSON.parse(decodeUtf8(bytes));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("bundle manifest is not a JSON object");
  }
  return value as BundleManifest;
}
