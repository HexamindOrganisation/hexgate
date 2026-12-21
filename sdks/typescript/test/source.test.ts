import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeAndVerifyPlatformBundle, PolicyBundle, PolicySourceError } from "../src/index.js";
import { loadLocalBundle } from "../src/node.js";
import { copyFixture, platformPayload, REFUND_ORDER, testPublicKey } from "./helpers/fixtures.js";

describe("decodeAndVerifyPlatformBundle", () => {
  it("decodes and verifies a platform payload", async () => {
    const bundle = await decodeAndVerifyPlatformBundle(
      await platformPayload("refund_order"),
      await testPublicKey(),
    );
    expect(bundle).toBeInstanceOf(PolicyBundle);
    expect(bundle?.sourcePath).toBeNull();
    expect(bundle?.isSigned).toBe(true);
  });

  it.each(["bundle_wasm_b64", "bundle_manifest", "bundle_signature_b64"] as const)(
    "returns null when %s is missing or empty",
    async (field) => {
      const key = await testPublicKey();
      const payload = await platformPayload("refund_order");
      expect(await decodeAndVerifyPlatformBundle({ ...payload, [field]: null }, key)).toBeNull();
      expect(await decodeAndVerifyPlatformBundle({ ...payload, [field]: "" }, key)).toBeNull();
    },
  );

  it("refuses malformed base64", async () => {
    const payload = { ...(await platformPayload("refund_order")), bundle_signature_b64: "abcde" };
    await expect(decodeAndVerifyPlatformBundle(payload, new Uint8Array(32))).rejects.toThrow(
      /^platform served a bundle but its base64 is malformed/,
    );
  });

  it("refuses a bad signature, and checks it before integrity", async () => {
    const payload = await platformPayload("refund_order");
    const wasm = Buffer.from(payload.bundle_wasm_b64, "base64");
    wasm[0] = (wasm[0] ?? 0) ^ 0xff;
    const tampered = { ...payload, bundle_wasm_b64: wasm.toString("base64") };
    const wrongKey = new Uint8Array(32).fill(7);

    await expect(decodeAndVerifyPlatformBundle(tampered, wrongKey)).rejects.toThrow(
      /failed verification: bundle signature verification failed/,
    );
    const key = await testPublicKey();
    await expect(decodeAndVerifyPlatformBundle(tampered, key)).rejects.toThrow(
      /failed verification: wasm hash mismatch.*Refusing to run/,
    );
  });

  it("refuses a manifest changed after signing", async () => {
    const payload = await platformPayload("refund_order");
    const tampered = { ...payload, bundle_manifest: `${payload.bundle_manifest}\n` };
    const key = await testPublicKey();
    await expect(decodeAndVerifyPlatformBundle(tampered, key)).rejects.toThrow(PolicySourceError);
  });
});

describe("loadLocalBundle", () => {
  it("loads with integrity only when no key is given", async () => {
    const bundle = await loadLocalBundle(REFUND_ORDER);
    expect(bundle.isSigned).toBe(true);
  });

  it("verifies the signature when a key is given", async () => {
    await expect(
      loadLocalBundle(REFUND_ORDER, { publicKey: await testPublicKey() }),
    ).resolves.toBeInstanceOf(PolicyBundle);
    await expect(
      loadLocalBundle(REFUND_ORDER, { publicKey: new Uint8Array(32).fill(3) }),
    ).rejects.toThrow(/failed signature verification/);
  });

  it("checks integrity before the signature", async () => {
    const dir = await copyFixture("refund_order");
    await writeFile(
      join(dir, "policy.rego"),
      `${await readFile(join(dir, "policy.rego"), "utf8")}#\n`,
    );
    await expect(loadLocalBundle(dir, { publicKey: new Uint8Array(32).fill(3) })).rejects.toThrow(
      /failed to load: rego hash mismatch/,
    );
  });

  it("wraps load errors", async () => {
    await expect(loadLocalBundle(join(REFUND_ORDER, "missing"))).rejects.toThrow(PolicySourceError);
  });
});
