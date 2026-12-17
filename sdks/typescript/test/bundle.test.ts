import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BundleIntegrityError,
  BundleLoadError,
  BundleSignatureError,
  PolicyBundle,
} from "../src/index.js";
import { copyFixture, REFUND_ORDER, testPublicKey } from "./helpers/fixtures.js";

describe("PolicyBundle.fromDisk", () => {
  it("loads the refund_order bundle built by the Python SDK", async () => {
    const bundle = await PolicyBundle.fromDisk(REFUND_ORDER);
    expect(bundle.isSigned).toBe(true);
    expect(bundle.signature).toHaveLength(64);
    expect(bundle.manifest.version).toBe(1);
    expect(bundle.manifest.source).toBe("policy.yaml");
    expect(bundle.sourcePath).toBe(join(REFUND_ORDER, "policy.yaml"));
    expect(bundle.regoText).toContain("package hexgate.policy");
    expect(bundle.wasmHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("passes integrity and signature checks", async () => {
    const bundle = await PolicyBundle.fromDisk(REFUND_ORDER);
    expect(() => bundle.verifyIntegrity()).not.toThrow();
    const key = await testPublicKey();
    expect(() => bundle.verifySignature(key)).not.toThrow();
  });

  it("loads an unsigned bundle, which then fails the signature check", async () => {
    const dir = await copyFixture("refund_order");
    await rm(join(dir, "policy.bundle.json.sig"));
    const bundle = await PolicyBundle.fromDisk(dir);
    expect(bundle.isSigned).toBe(false);
    bundle.verifyIntegrity();
    expect(() => bundle.verifySignature(new Uint8Array(32))).toThrow(/bundle has no signature/);
  });

  it("refuses a path that is not a directory", async () => {
    await expect(PolicyBundle.fromDisk(join(REFUND_ORDER, "policy.wasm"))).rejects.toThrow(
      BundleLoadError,
    );
    await expect(PolicyBundle.fromDisk(join(REFUND_ORDER, "nope"))).rejects.toThrow(
      /^not a directory/,
    );
  });

  it("refuses a directory with no manifest", async () => {
    const dir = await copyFixture("refund_order");
    await rm(join(dir, "policy.bundle.json"));
    await expect(PolicyBundle.fromDisk(dir)).rejects.toThrow(/no \*\.bundle\.json found/);
  });

  it("refuses a directory with several manifests", async () => {
    const dir = await copyFixture("refund_order");
    await writeFile(join(dir, "other.bundle.json"), "{}");
    await expect(PolicyBundle.fromDisk(dir)).rejects.toThrow(/multiple bundle manifests/);
  });

  it.each(["policy.yaml", "policy.rego", "policy.wasm"])(
    "refuses a bundle missing %s",
    async (file) => {
      const dir = await copyFixture("refund_order");
      await rm(join(dir, file));
      await expect(PolicyBundle.fromDisk(dir)).rejects.toThrow(`is missing ${file}`);
    },
  );

  it("refuses a manifest that is not JSON, or starts with a BOM", async () => {
    const dir = await copyFixture("refund_order");
    const manifest = await readFile(join(dir, "policy.bundle.json"));
    await writeFile(
      join(dir, "policy.bundle.json"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), manifest]),
    );
    await expect(PolicyBundle.fromDisk(dir)).rejects.toThrow(/^cannot read/);
    await writeFile(join(dir, "policy.bundle.json"), "not json");
    await expect(PolicyBundle.fromDisk(dir)).rejects.toThrow(BundleLoadError);
  });

  it("ignores a directory named like a manifest's sibling files", async () => {
    const dir = await copyFixture("refund_order");
    await mkdir(join(dir, "policy.bundle.json.sig.d"));
    await expect(PolicyBundle.fromDisk(dir)).resolves.toBeInstanceOf(PolicyBundle);
  });
});

describe("PolicyBundle.verifyIntegrity on tampered bundles", () => {
  async function tamper(file: string, edit: (bytes: Buffer) => Buffer) {
    const dir = await copyFixture("refund_order");
    const path = join(dir, file);
    await writeFile(path, edit(await readFile(path)));
    return PolicyBundle.fromDisk(dir);
  }

  it("detects a modified wasm", async () => {
    const bundle = await tamper("policy.wasm", (b) => {
      b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 0xff;
      return b;
    });
    expect(() => bundle.verifyIntegrity()).toThrow(/^wasm hash mismatch/);
  });

  it("detects a modified rego", async () => {
    const bundle = await tamper("policy.rego", (b) =>
      Buffer.concat([b, Buffer.from("\n# edited\n")]),
    );
    expect(() => bundle.verifyIntegrity()).toThrow(/^rego hash mismatch/);
  });

  it("accepts a rego whose line endings became CRLF, like Python's text read", async () => {
    const bundle = await tamper("policy.rego", (b) =>
      Buffer.from(b.toString("utf8").replace(/\n/g, "\r\n")),
    );
    expect(() => bundle.verifyIntegrity()).not.toThrow();
  });

  it("detects a modified yaml", async () => {
    const bundle = await tamper("policy.yaml", (b) =>
      Buffer.from(b.toString("utf8").replace("<= 50", "<= 5000")),
    );
    expect(() => bundle.verifyIntegrity()).toThrow(/^source\.yaml hash mismatch/);
  });

  it("refuses a manifest without wasm_hash", async () => {
    const bundle = await tamper("policy.bundle.json", (b) => {
      const manifest = JSON.parse(b.toString("utf8"));
      manifest.wasm_hash = null;
      return Buffer.from(JSON.stringify(manifest));
    });
    expect(() => bundle.verifyIntegrity()).toThrow(/no wasm_hash/);
  });

  it("a re-hashed manifest passes integrity but fails the signature", async () => {
    const dir = await copyFixture("refund_order");
    const yaml = (await readFile(join(dir, "policy.yaml"), "utf8")).replace("<= 50", "<= 5000");
    await writeFile(join(dir, "policy.yaml"), yaml);
    const manifest = JSON.parse(await readFile(join(dir, "policy.bundle.json"), "utf8"));
    const { createHash } = await import("node:crypto");
    manifest.source_hash = createHash("sha256").update(yaml).digest("hex");
    await writeFile(join(dir, "policy.bundle.json"), JSON.stringify(manifest, null, 2));

    const bundle = await PolicyBundle.fromDisk(dir);
    expect(() => bundle.verifyIntegrity()).not.toThrow();
    const key = await testPublicKey();
    expect(() => bundle.verifySignature(key)).toThrow(BundleSignatureError);
    expect(() => bundle.verifySignature(key)).toThrow(/signature does not match payload/);
  });

  it("a whitespace-only manifest change breaks the signature", async () => {
    const bundle = await tamper("policy.bundle.json", (b) => Buffer.concat([b, Buffer.from(" ")]));
    expect(() => bundle.verifyIntegrity()).not.toThrow();
    expect(() => bundle.verifySignature(new Uint8Array(32).fill(1))).toThrow(BundleSignatureError);
    const key = await testPublicKey();
    expect(() => bundle.verifySignature(key)).toThrow(BundleSignatureError);
  });

  it("error classes are distinct", async () => {
    const bundle = await tamper("policy.wasm", (b) => b.subarray(0, 100));
    expect(() => bundle.verifyIntegrity()).toThrow(BundleIntegrityError);
  });
});

describe("PolicyBundle.fromParts", () => {
  it("checks only the wasm hash", async () => {
    const wasmBytes = await readFile(join(REFUND_ORDER, "policy.wasm"));
    const manifestBytes = await readFile(join(REFUND_ORDER, "policy.bundle.json"));
    const bundle = PolicyBundle.fromParts({ wasmBytes, manifestBytes });
    expect(bundle.sourcePath).toBeNull();
    expect(bundle.regoText).toBe("");
    expect(bundle.isSigned).toBe(false);
    bundle.verifyIntegrity();
  });

  it("refuses a manifest that is not a JSON object", () => {
    const wasmBytes = new Uint8Array();
    expect(() =>
      PolicyBundle.fromParts({ wasmBytes, manifestBytes: new TextEncoder().encode("[1]") }),
    ).toThrow("bundle manifest is not a JSON object");
    expect(() =>
      PolicyBundle.fromParts({ wasmBytes, manifestBytes: new TextEncoder().encode("{") }),
    ).toThrow(/^bundle manifest is not valid JSON/);
  });
});
