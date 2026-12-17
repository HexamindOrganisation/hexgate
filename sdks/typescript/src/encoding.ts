const STANDARD = /[^A-Za-z0-9+/=]/g;

/**
 * Decode base64 the way Python's non-validating `base64.b64decode` does:
 * characters outside the alphabet are dropped, then the padding must be right.
 * Throws `Error` on malformed input.
 */
export function decodeBase64(text: string): Uint8Array {
  const cleaned = text.replace(STANDARD, "");
  const body = cleaned.replace(/=+$/, "");
  if (body.includes("=") || cleaned.length % 4 !== 0 || body.length % 4 === 1) {
    throw new Error("Incorrect padding");
  }
  return new Uint8Array(Buffer.from(body, "base64"));
}

/** Decode base64url, tolerating missing padding (Python `decode_key`). */
export function decodeBase64Url(text: string): Uint8Array {
  const trimmed = text.trim();
  const padded = trimmed + "=".repeat((4 - (trimmed.length % 4)) % 4);
  return decodeBase64(padded.replace(/-/g, "+").replace(/_/g, "/"));
}

/** Encode raw bytes as base64url without padding (Python `encode_key`). */
export function encodeBase64Url(raw: Uint8Array): string {
  return Buffer.from(raw).toString("base64url");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Strict UTF-8 decode. A BOM is kept, as Python's `bytes.decode("utf-8")` does. */
export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8.decode(bytes);
}
