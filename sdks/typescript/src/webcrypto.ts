/**
 * Hashing and signature checks on the Web Crypto API (`globalThis.crypto`),
 * so the core runs wherever Web Crypto does: Node 20+, Deno, Bun, edge
 * runtimes and browsers. Web Crypto is asynchronous, hence the promises.
 */

function subtle(): SubtleCrypto {
  const api = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (api === undefined) {
    throw new Error("the Web Crypto API (globalThis.crypto.subtle) is not available");
  }
  return api;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/** Lowercase hex sha256 of `data`; a string is hashed as UTF-8. */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = new Uint8Array(await subtle().digest("SHA-256", bytes));
  let hex = "";
  for (const byte of digest) hex += HEX[byte];
  return hex;
}

/**
 * Import a raw 32-byte Ed25519 public key. Rejects with the runtime's error
 * when it refuses the key (for example, bytes that are not a curve point).
 */
export function importEd25519PublicKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
}

/** Verify a raw Ed25519 signature over `data`. Resolves false on a mismatch. */
export function verifyEd25519(
  key: CryptoKey,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  return subtle().verify({ name: "Ed25519" }, key, signature, data);
}
