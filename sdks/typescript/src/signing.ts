import { createPublicKey, verify } from "node:crypto";
import { decodeBase64Url, encodeBase64Url } from "./encoding.js";
import { SignatureError } from "./errors.js";

/**
 * Ed25519 verification for policy bundles, with the platform's conventions:
 * raw 32-byte public keys, raw 64-byte signatures, base64url text encoding.
 * The bundle key is the same trust root the SDK uses for biscuits.
 */

const PUBLIC_KEY_LENGTH = 32;
const SIGNATURE_LENGTH = 64;

/** Decode a base64url key or signature to raw bytes. Throws `SignatureError`. */
export function decodeKey(encoded: string): Uint8Array {
  try {
    return decodeBase64Url(encoded);
  } catch (error) {
    throw new SignatureError(`not valid base64url: ${(error as Error).message}`, { cause: error });
  }
}

/** Encode a raw key or signature as base64url without padding. */
export function encodeKey(raw: Uint8Array): string {
  return encodeBase64Url(raw);
}

/**
 * Verify `signature` over `data` with a raw 32-byte Ed25519 public key.
 * Returns on success; throws `SignatureError` on a bad key, a malformed
 * signature, or a mismatch.
 */
export function verifyBytes(
  data: Uint8Array,
  signature: Uint8Array,
  publicKeyRaw: Uint8Array,
): void {
  if (publicKeyRaw.length !== PUBLIC_KEY_LENGTH) {
    throw new SignatureError(
      `invalid public key: An Ed25519 public key is ${PUBLIC_KEY_LENGTH} bytes long, got ${publicKeyRaw.length}`,
    );
  }
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: encodeBase64Url(publicKeyRaw) },
      format: "jwk",
    });
  } catch (error) {
    throw new SignatureError(`invalid public key: ${(error as Error).message}`, { cause: error });
  }
  let valid = false;
  if (signature.length === SIGNATURE_LENGTH) {
    try {
      valid = verify(null, data, key, signature);
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    throw new SignatureError("signature does not match payload");
  }
}
