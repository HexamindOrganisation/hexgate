import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach } from "vitest";
import { decodeKey } from "../../src/index.js";

export const FIXTURES = resolve(import.meta.dirname, "../../fixtures");
export const REFUND_ORDER = join(FIXTURES, "refund_order");

export async function testPublicKey(): Promise<Uint8Array> {
  return decodeKey(await readFile(join(FIXTURES, "keys/test.public"), "utf8"));
}

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Copy a fixture bundle into a fresh temp directory, removed after the test. */
export async function copyFixture(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hexgate-ts-"));
  created.push(dir);
  await cp(join(FIXTURES, name), dir, { recursive: true });
  return dir;
}

/** Same fixture as a platform payload: standard base64 wasm and signature. */
export async function platformPayload(name: string) {
  const dir = join(FIXTURES, name);
  return {
    bundle_wasm_b64: (await readFile(join(dir, "policy.wasm"))).toString("base64"),
    bundle_manifest: await readFile(join(dir, "policy.bundle.json"), "utf8"),
    bundle_signature_b64: (await readFile(join(dir, "policy.bundle.json.sig"))).toString("base64"),
  };
}
