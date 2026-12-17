import { PolicyBundle } from "./bundle.js";
import { decodeBase64 } from "./encoding.js";
import {
  BundleIntegrityError,
  BundleLoadError,
  BundleSignatureError,
  PolicySourceError,
} from "./errors.js";

/** The bundle fields of a platform agent response (`GET` agent payload). */
export interface PlatformBundlePayload {
  bundle_wasm_b64?: string | null;
  /** Manifest JSON text, signed byte for byte. */
  bundle_manifest?: string | null;
  bundle_signature_b64?: string | null;
}

/**
 * Decode and verify the bundle of a platform response. Port of
 * `decode_and_verify_platform_bundle`.
 *
 * Returns null when the platform served no compiled bundle. Otherwise checks
 * the signature first, then the wasm hash, and throws `PolicySourceError` on
 * any failure: a bad bundle is never silently downgraded.
 */
export function decodeAndVerifyPlatformBundle(
  payload: PlatformBundlePayload,
  publicKeyRaw: Uint8Array,
): PolicyBundle | null {
  const wasmB64 = payload.bundle_wasm_b64;
  const manifestText = payload.bundle_manifest;
  const sigB64 = payload.bundle_signature_b64;
  if (!wasmB64 || !manifestText || !sigB64) {
    return null;
  }

  let wasmBytes: Uint8Array;
  let signature: Uint8Array;
  try {
    wasmBytes = decodeBase64(wasmB64);
    signature = decodeBase64(sigB64);
  } catch (error) {
    throw new PolicySourceError(
      `platform served a bundle but its base64 is malformed: ${(error as Error).message}`,
      { cause: error },
    );
  }

  const bundle = PolicyBundle.fromParts({
    wasmBytes,
    manifestBytes: new TextEncoder().encode(manifestText),
    signature,
  });
  try {
    bundle.verifySignature(publicKeyRaw);
    bundle.verifyIntegrity();
  } catch (error) {
    if (error instanceof BundleSignatureError || error instanceof BundleIntegrityError) {
      throw new PolicySourceError(
        `platform-served policy bundle failed verification: ${error.message}. Refusing to run rather than silently downgrading to the pydantic engine.`,
        { cause: error },
      );
    }
    throw error;
  }
  return bundle;
}

export interface LocalBundleOptions {
  /**
   * Raw 32-byte Ed25519 public key. When set, the bundle must carry a valid
   * signature. When absent, only integrity is checked (dev loop).
   */
  publicKey?: Uint8Array;
}

/**
 * Load and verify a `hexgate policy build` directory, as the Python SDK does
 * for `HEXGATE_LOCAL_POLICY`: integrity first, then the signature when a
 * public key is given. Throws `PolicySourceError`.
 */
export async function loadLocalBundle(
  directory: string,
  options: LocalBundleOptions = {},
): Promise<PolicyBundle> {
  let bundle: PolicyBundle;
  try {
    bundle = await PolicyBundle.fromDisk(directory);
    bundle.verifyIntegrity();
  } catch (error) {
    if (error instanceof BundleLoadError || error instanceof BundleIntegrityError) {
      throw new PolicySourceError(
        `local policy bundle at ${directory} failed to load: ${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }

  if (options.publicKey !== undefined) {
    try {
      bundle.verifySignature(options.publicKey);
    } catch (error) {
      if (error instanceof BundleSignatureError) {
        throw new PolicySourceError(
          `local policy bundle at ${directory} failed signature verification: ${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
  }
  return bundle;
}
