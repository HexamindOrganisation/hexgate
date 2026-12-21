import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WasmEvalError, WasmPolicy } from "../src/index.js";
import { loadBundleFromDisk } from "../src/node.js";
import { FIXTURES, REFUND_ORDER } from "./helpers/fixtures.js";

const refundWasm = () => readFile(join(REFUND_ORDER, "policy.wasm"));
const input = (amount: unknown, role = "billing") => ({
  role,
  tool: "refund_order",
  args: { amount, currency: "USD" },
});

describe("WasmPolicy", () => {
  it("evaluates the refund_order module", async () => {
    const policy = WasmPolicy.fromBytes(await refundWasm());
    expect(policy.decide(input(400))).toEqual({
      allow: true,
      requiresApproval: false,
      violations: [],
    });
    expect(policy.decide(input(400, "support"))).toEqual({
      allow: false,
      requiresApproval: false,
      violations: ["args.amount <= 50"],
    });
  });

  it("resets the heap: many decisions give the same answer", async () => {
    const policy = WasmPolicy.fromBytes(await refundWasm());
    const first = policy.decide(input(400, "support"));
    const bigArgs = { amount: 10, currency: "USD", note: "x".repeat(200_000) };
    for (let i = 0; i < 2_000; i++) {
      policy.decide(i % 2 ? input(i) : { role: "billing", tool: "refund_order", args: bigArgs });
    }
    expect(policy.decide(input(400, "support"))).toEqual(first);
  });

  it("is independent between calls", async () => {
    const policy = WasmPolicy.fromBytes(await refundWasm());
    expect(policy.decide(input(600)).allow).toBe(false);
    expect(policy.decide(input(10)).allow).toBe(true);
    expect(policy.decide(input(600)).allow).toBe(false);
  });

  it("refuses non-finite numbers instead of sending null", async () => {
    const policy = WasmPolicy.fromBytes(await refundWasm());
    for (const amount of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => policy.decide(input(amount))).toThrow(/non-finite number/);
    }
    expect(policy.decide(input(10)).allow).toBe(true);
  });

  it("refuses integers beyond 2^53 - 1 and BigInt, accepts the safe range", async () => {
    const policy = WasmPolicy.fromBytes(await refundWasm());
    for (const amount of [2 ** 53, -(2 ** 53), 2 ** 53 + 2, 1e20]) {
      expect(() => policy.decide(input(amount))).toThrow(/integer beyond 2\^53 - 1/);
    }
    expect(() => policy.decide(input(10n))).toThrow(/BigInt/);
    const deep = { role: "billing", tool: "refund_order", args: { a: [{ b: 2 ** 60 }] } };
    expect(() => policy.decide(deep)).toThrow(WasmEvalError);
    expect(policy.decide(input(Number.MAX_SAFE_INTEGER)).allow).toBe(false);
    expect(policy.decide(input(0.5)).allow).toBe(true);
  });

  it("refuses bytes that are not a wasm module", () => {
    expect(() => WasmPolicy.fromBytes(new TextEncoder().encode("hello"))).toThrow(
      /bad magic header/,
    );
    expect(() => WasmPolicy.fromBytes(new Uint8Array([0, 0x61, 0x73, 0x6d, 9, 9]))).toThrow(
      WasmEvalError,
    );
  });

  it("refuses a module importing something the host does not provide", () => {
    // (module (import "env" "foo" (func)))
    const wasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x02,
      0x0b, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x03, 0x66, 0x6f, 0x6f, 0x00, 0x00,
    ]);
    expect(() => WasmPolicy.fromBytes(wasm)).toThrow(/bundle imports env\.foo/);
  });

  it("refuses an unknown entrypoint", async () => {
    const wasm = await refundWasm();
    expect(() => WasmPolicy.fromBytes(wasm, "hexgate/policy/nope")).toThrow(
      /entrypoint "hexgate\/policy\/nope" not in bundle \(available: \["hexgate\/policy\/decision"\]\)/,
    );
  });

  it("refuses a policy that calls a host builtin", async () => {
    const wasm = await readFile(join(FIXTURES, "wasm_edge/builtin.wasm"));
    const policy = WasmPolicy.fromBytes(wasm);
    expect(() => policy.decide(input(1))).toThrow(/unsupported Rego builtin \(builtin0, id=\d+\)/);
  });

  it("caches instances by wasm content", async () => {
    const bytes = await refundWasm();
    expect(await WasmPolicy.fromBytesCached(bytes)).toBe(
      await WasmPolicy.fromBytesCached(new Uint8Array(bytes)),
    );
    const a = await loadBundleFromDisk(REFUND_ORDER);
    const b = await loadBundleFromDisk(REFUND_ORDER);
    expect(a.policy()).toBe(b.policy());
  });
});
