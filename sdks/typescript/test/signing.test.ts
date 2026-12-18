import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeKey, encodeKey, SignatureError, verifyBytes } from "../src/index.js";

function rawKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return { publicRaw: decodeKey(jwk.x as string), privateKey };
}

describe("verifyBytes", () => {
  const data = new TextEncoder().encode('{"version": 1}');

  it("accepts a valid signature", async () => {
    const { publicRaw, privateKey } = rawKeyPair();
    await expect(
      verifyBytes(data, sign(null, data, privateKey), publicRaw),
    ).resolves.toBeUndefined();
  });

  it("rejects a signature over other bytes", async () => {
    const { publicRaw, privateKey } = rawKeyPair();
    const other = sign(null, new TextEncoder().encode("{}"), privateKey);
    await expect(verifyBytes(data, other, publicRaw)).rejects.toThrow(
      "signature does not match payload",
    );
  });

  it("rejects another key", async () => {
    const { privateKey } = rawKeyPair();
    const { publicRaw } = rawKeyPair();
    await expect(verifyBytes(data, sign(null, data, privateKey), publicRaw)).rejects.toThrow(
      SignatureError,
    );
  });

  it("rejects a truncated signature", async () => {
    const { publicRaw, privateKey } = rawKeyPair();
    const signature = sign(null, data, privateKey).subarray(0, 63);
    await expect(verifyBytes(data, signature, publicRaw)).rejects.toThrow(
      "signature does not match payload",
    );
  });

  it("rejects a public key that is not 32 bytes", async () => {
    await expect(verifyBytes(data, new Uint8Array(64), new Uint8Array(31))).rejects.toThrow(
      /^invalid public key/,
    );
  });
});

describe("decodeKey / encodeKey", () => {
  it("round-trips without padding", async () => {
    const raw = new Uint8Array(32).map((_, i) => i * 7);
    const text = encodeKey(raw);
    expect(text).not.toContain("=");
    expect(decodeKey(text)).toEqual(raw);
    expect(decodeKey(`  ${text}\n`)).toEqual(raw);
  });

  it("rejects text that is not base64url", async () => {
    expect(() => decodeKey("abcde")).toThrow(SignatureError);
  });
});
