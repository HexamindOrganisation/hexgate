import { describe, expect, it } from "vitest";
import { DecisionOutcome } from "../src/index.js";
import { loadLocalBundle } from "../src/node.js";
import { REFUND_ORDER, testPublicKey } from "./helpers/fixtures.js";

const bundle = await loadLocalBundle(REFUND_ORDER, { publicKey: await testPublicKey() });

describe("success criterion: the README refund_order example", () => {
  const refund = { tool: "refund_order", args: { amount: 400, currency: "USD" } };

  it("support is denied a 400 USD refund", () => {
    const { verdict, decidingRole } = bundle.evaluateRoles({ ...refund, roles: ["support"] });
    expect(verdict.outcome).toBe(DecisionOutcome.DENY);
    expect(verdict.reason).toBe('Policy denied tool "refund_order": args.amount <= 50');
    expect(decidingRole).toBeNull();
  });

  it("billing is allowed the same refund", () => {
    const { verdict, decidingRole } = bundle.evaluateRoles({ ...refund, roles: ["billing"] });
    expect(verdict.outcome).toBe(DecisionOutcome.ALLOW);
    expect(decidingRole).toBe("billing");
  });

  it("a caller holding both roles is allowed, credited to billing", () => {
    const { verdict, decidingRole } = bundle.evaluateRoles({
      ...refund,
      roles: ["support", "billing"],
    });
    expect(verdict.outcome).toBe(DecisionOutcome.ALLOW);
    expect(decidingRole).toBe("billing");
  });
});
