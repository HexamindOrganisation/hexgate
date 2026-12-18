import { PolicyBundle } from "./bundle.js";
import { decodeBase64 } from "./encoding.js";
import { BundleIntegrityError, BundleSignatureError, PolicySourceError } from "./errors.js";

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
 * Resolves to null when the platform served no compiled bundle. Otherwise
 * checks the signature first, then the wasm hash, and rejects with
 * `PolicySourceError` on any failure: a bad bundle is never silently
 * downgraded.
 */
export async function decodeAndVerifyPlatformBundle(
  payload: PlatformBundlePayload,
  publicKeyRaw: Uint8Array,
): Promise<PolicyBundle | null> {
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

  const bundle = await PolicyBundle.fromParts({
    wasmBytes,
    manifestBytes: new TextEncoder().encode(manifestText),
    signature,
  });
  try {
    await bundle.verifySignature(publicKeyRaw);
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
