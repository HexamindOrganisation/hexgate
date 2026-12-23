// Smoke-test the built package (dist/) the way consumers load it, in ESM and
// in CommonJS. Run by `pnpm check` after the build.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const REFUND_ORDER = join(ROOT, "fixtures/refund_order");
const require = createRequire(import.meta.url);

// 1. Only the node entry may reach Node modules: the main entry and the
//    shared chunks must load where `node:*` does not exist.
for (const name of await readdir(DIST)) {
  if (!/\.(c?js)$/.test(name) || name.startsWith("node.")) continue;
  const code = await readFile(join(DIST, name), "utf8");
  assert.doesNotMatch(code, /["']node:/, `dist/${name} imports a Node module`);
}

async function check(format, core, node) {
  const key = core.decodeKey(await readFile(join(ROOT, "fixtures/keys/test.public"), "utf8"));
  const bundle = await node.loadLocalBundle(REFUND_ORDER, { publicKey: key });

  // 2. Both entry points share one copy of the classes.
  assert.ok(bundle instanceof core.PolicyBundle, `${format}: PolicyBundle differs between entries`);
  await assert.rejects(
    node.loadLocalBundle(join(REFUND_ORDER, "missing")),
    (error) => error instanceof core.PolicySourceError,
    `${format}: PolicySourceError differs between entries`,
  );

  // 3. A decision end to end.
  const { verdict, decidingRole } = bundle.evaluateRoles({
    roles: ["support", "billing"],
    tool: "refund_order",
    args: { amount: 400, currency: "USD" },
  });
  assert.equal(verdict.outcome, "allow", `${format}: wrong outcome`);
  assert.equal(decidingRole, "billing", `${format}: wrong deciding role`);

  // 4. The platform client is exported, and refuses a malformed key offline.
  const client = new core.HexgateClient({
    apiKey: "not-a-key",
    fetch: () => assert.fail("no request"),
  });
  await assert.rejects(client.getAgent("bot"), core.HexgateApiError);
}

await check("esm", await import(join(DIST, "index.js")), await import(join(DIST, "node.js")));
await check("cjs", require(join(DIST, "index.cjs")), require(join(DIST, "node.cjs")));
console.log("dist: esm and cjs entry points OK");
