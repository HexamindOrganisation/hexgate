import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeBase64, decodeBase64Url, encodeBase64Url } from "../src/encoding.js";

// The codec is hand-written so the core needs no Node `Buffer`; Node's own
// codec is the reference here.
describe("base64 codec", () => {
  it("matches Node's codec on random data of every length up to 96 bytes", () => {
    for (let length = 0; length <= 96; length++) {
      const bytes = new Uint8Array(randomBytes(length));
      const standard = Buffer.from(bytes).toString("base64");
      const url = Buffer.from(bytes).toString("base64url");
      expect(decodeBase64(standard)).toEqual(bytes);
      expect(encodeBase64Url(bytes)).toBe(url);
      expect(decodeBase64Url(url)).toEqual(bytes);
    }
  });

  it("ignores bits past the last full byte, like Python", () => {
    expect(decodeBase64("YR==")).toEqual(new Uint8Array(Buffer.from("YR==", "base64")));
  });
});
