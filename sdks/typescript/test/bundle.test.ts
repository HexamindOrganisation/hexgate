import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BundleIntegrityError,
  BundleLoadError,
  BundleSignatureError,
  PolicyBundle,
} from "../src/index.js";
import { loadBundleFromDisk } from "../src/node.js";
import { copyFixture, REFUND_ORDER, testPublicKey } from "./helpers/fixtures.js";

describe("loadBundleFromDisk", () => {
  it("loads the refund_order bundle built by the Python SDK", async () => {
    const bundle = await loadBundleFromDisk(REFUND_ORDER);
    expect(bundle.isSigned).toBe(true);
    expect(bundle.signature).toHaveLength(64);
    expect(bundle.manifest.version).toBe(1);
    expect(bundle.manifest.source).toBe("policy.yaml");
    expect(bundle.sourcePath).toBe(join(REFUND_ORDER, "policy.yaml"));
    expect(bundle.regoText).toContain("package hexgate.policy");
    expect(bundle.wasmHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("passes integrity and signature checks", async () => {
    const bundle = await loadBundleFromDisk(REFUND_ORDER);
    expect(() => bundle.verifyIntegrity()).not.toThrow();
    const key = await testPublicKey();
    await expect(bundle.verifySignature(key)).resolves.toBeUndefined();
  });

  it("loads an unsigned bundle, which then fails the signature check", async () => {
    const dir = await copyFixture("refund_order");
    await rm(join(dir, "policy.bundle.json.sig"));
    const bundle = await loadBundleFromDisk(dir);
    expect(bundle.isSigned).toBe(false);
    bundle.verifyIntegrity();
    await expect(bundle.verifySignature(new Uint8Array(32))).rejects.toThrow(
      /bundle has no signature/,
    );
  });

  it("refuses a path that is not a directory", async () => {
    await expect(loadBundleFromDisk(join(REFUND_ORDER, "policy.wasm"))).rejects.toThrow(
      BundleLoadError,
    );
    await expect(loadBundleFromDisk(join(REFUND_ORDER, "nope"))).rejects.toThrow(
      /^not a directory/,
    );
  });

  it("refuses a directory with no manifest", async () => {
    const dir = await copyFixture("refund_order");
    await rm(join(dir, "policy.bundle.json"));
    await expect(loadBundleFromDisk(dir)).rejects.toThrow(/no \*\.bundle\.json found/);
  });

  it("refuses a directory with several manifests", async () => {
    const dir = await copyFixture("refund_order");
    await writeFile(join(dir, "other.bundle.json"), "{}");
    await expect(loadBundleFromDisk(dir)).rejects.toThrow(/multiple bundle manifests/);
  });

  it.each(["policy.yaml", "policy.rego", "policy.wasm"])(
    "refuses a bundle missing %s",
    async (file) => {
      const dir = await copyFixture("refund_order");
      await rm(join(dir, file));
      await expect(loadBundleFromDisk(dir)).rejects.toThrow(`is missing ${file}`);
    },
  );

  it("refuses a manifest that is not JSON, or starts with a BOM", async () => {
    const dir = await copyFixture("refund_order");
    const manifest = await readFile(join(dir, "policy.bundle.json"));
    await writeFile(
      join(dir, "policy.bundle.json"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), manifest]),
    );
    await expect(loadBundleFromDisk(dir)).rejects.toThrow(/^cannot read/);
    await writeFile(join(dir, "policy.bundle.json"), "not json");
    await expect(loadBundleFromDisk(dir)).rejects.toThrow(BundleLoadError);
  });

  it("ignores a directory named like a manifest's sibling files", async () => {
    const dir = await copyFixture("refund_order");
    await mkdir(join(dir, "policy.bundle.json.sig.d"));
    await expect(loadBundleFromDisk(dir)).resolves.toBeInstanceOf(PolicyBundle);
  });
});

describe("PolicyBundle.verifyIntegrity on tampered bundles", () => {
  async function tamper(file: string, edit: (bytes: Buffer) => Buffer) {
    const dir = await copyFixture("refund_order");
    const path = join(dir, file);
    await writeFile(path, edit(await readFile(path)));
    return loadBundleFromDisk(dir);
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

    const bundle = await loadBundleFromDisk(dir);
    expect(() => bundle.verifyIntegrity()).not.toThrow();
    const key = await testPublicKey();
    await expect(bundle.verifySignature(key)).rejects.toThrow(BundleSignatureError);
    await expect(bundle.verifySignature(key)).rejects.toThrow(/signature does not match payload/);
  });

  it("a whitespace-only manifest change breaks the signature", async () => {
    const bundle = await tamper("policy.bundle.json", (b) => Buffer.concat([b, Buffer.from(" ")]));
    expect(() => bundle.verifyIntegrity()).not.toThrow();
    await expect(bundle.verifySignature(new Uint8Array(32).fill(1))).rejects.toThrow(
      BundleSignatureError,
    );
    const key = await testPublicKey();
    await expect(bundle.verifySignature(key)).rejects.toThrow(BundleSignatureError);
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
    const bundle = await PolicyBundle.fromParts({ wasmBytes, manifestBytes });
    expect(bundle.sourcePath).toBeNull();
    expect(bundle.regoText).toBe("");
    expect(bundle.isSigned).toBe(false);
    bundle.verifyIntegrity();
  });

  it("refuses a manifest that is not a JSON object", async () => {
    const wasmBytes = new Uint8Array();
    await expect(
      PolicyBundle.fromParts({ wasmBytes, manifestBytes: new TextEncoder().encode("[1]") }),
    ).rejects.toThrow("bundle manifest is not a JSON object");
    await expect(
      PolicyBundle.fromParts({ wasmBytes, manifestBytes: new TextEncoder().encode("{") }),
    ).rejects.toThrow(/^bundle manifest is not valid JSON/);
  });
});

describe("PolicyBundle.fromFiles", () => {
  async function refundFiles() {
    const read = (name: string) => readFile(join(REFUND_ORDER, name));
    return {
      sourceBytes: await read("policy.yaml"),
      regoText: (await read("policy.rego")).toString("utf8"),
      wasmBytes: await read("policy.wasm"),
      manifestBytes: await read("policy.bundle.json"),
      signature: await read("policy.bundle.json.sig"),
    };
  }

  it("builds a full bundle in memory, with every hash checked", async () => {
    const bundle = await PolicyBundle.fromFiles(await refundFiles());
    expect(bundle.sourcePath).toBeNull();
    bundle.verifyIntegrity();
    await expect(bundle.verifySignature(await testPublicKey())).resolves.toBeUndefined();
  });

  it("checks the source and rego hashes", async () => {
    const files = await refundFiles();
    const edited = await PolicyBundle.fromFiles({ ...files, regoText: `${files.regoText}#\n` });
    expect(() => edited.verifyIntegrity()).toThrow(/^rego hash mismatch/);
    const yaml = await PolicyBundle.fromFiles({
      ...files,
      sourceBytes: new TextEncoder().encode("version: 1\n"),
    });
    expect(() => yaml.verifyIntegrity()).toThrow(/^source\.yaml hash mismatch/);
  });

  it("keeps its own copy of the bytes it verified", async () => {
    const files = await refundFiles();
    const bundle = await PolicyBundle.fromFiles(files);
    files.wasmBytes.fill(0);
    files.manifestBytes.fill(0x20);
    bundle.verifyIntegrity();
    await expect(bundle.verifySignature(await testPublicKey())).resolves.toBeUndefined();
    expect(
      bundle.evaluate({ tool: "refund_order", args: { amount: 10, currency: "USD" } }).outcome,
    ).toBe("allow");
  });
});
