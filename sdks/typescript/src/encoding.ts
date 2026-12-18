const STANDARD = /[^A-Za-z0-9+/=]/g;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ALPHABET_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const VALUES = new Map([...ALPHABET].map((char, i) => [char, i]));

/**
 * Decode base64 the way Python's non-validating `base64.b64decode` does:
 * characters outside the alphabet are dropped, then the padding must be right.
 * Bits left over after the last full byte are ignored, as Python does.
 * Throws `Error` on malformed input.
 */
export function decodeBase64(text: string): Uint8Array {
  const cleaned = text.replace(STANDARD, "");
  const body = cleaned.replace(/=+$/, "");
  if (body.includes("=") || cleaned.length % 4 !== 0 || body.length % 4 === 1) {
    throw new Error("Incorrect padding");
  }
  const out = new Uint8Array(Math.floor((body.length * 6) / 8));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of body) {
    buffer = (buffer << 6) | (VALUES.get(char) as number);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
}

/** Decode base64url, tolerating missing padding (Python `decode_key`). */
export function decodeBase64Url(text: string): Uint8Array {
  const trimmed = text.trim();
  const padded = trimmed + "=".repeat((4 - (trimmed.length % 4)) % 4);
  return decodeBase64(padded.replace(/-/g, "+").replace(/_/g, "/"));
}

/** Encode raw bytes as base64url without padding (Python `encode_key`). */
export function encodeBase64Url(raw: Uint8Array): string {
  let text = "";
  for (let i = 0; i < raw.length; i += 3) {
    const a = raw[i] as number;
    const b = raw[i + 1];
    const c = raw[i + 2];
    text += ALPHABET_URL[a >> 2];
    text += ALPHABET_URL[((a & 0x03) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) text += ALPHABET_URL[((b & 0x0f) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) text += ALPHABET_URL[c & 0x3f];
  }
  return text;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Strict UTF-8 decode. A BOM is kept, as Python's `bytes.decode("utf-8")` does. */
export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8.decode(bytes);
}
