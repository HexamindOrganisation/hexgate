// Port of the combine_role_verdicts tests in hexgate
// tests/security/test_decision.py, plus a replay of scenarios recorded with
// the Python SDK (scripts/record_combine.py).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  combineRoleVerdicts,
  DecisionOutcome,
  MAX_EVALUATED_ROLES,
  MAX_REASON_CHARS,
  makeVerdict,
  resolveRoleSet,
  type Verdict,
  type VerdictInit,
} from "../src/index.js";

function engine(table: Record<string, Verdict>) {
  const seen: (string | null)[] = [];
  const evaluate = (role: string | null) => {
    seen.push(role);
    const verdict = table[role ?? "\0default"];
    if (!verdict) throw new Error(`no verdict for ${role}`);
    return verdict;
  };
  return { evaluate, seen };
}

const ALLOW = makeVerdict({ outcome: DecisionOutcome.ALLOW });
const deny = (reason = "nope", extra: Omit<VerdictInit, "outcome" | "reason"> = {}) =>
  makeVerdict({ outcome: DecisionOutcome.DENY, reason, ...extra });
const approval = (reason = "needs a human") =>
  makeVerdict({ outcome: DecisionOutcome.NEEDS_APPROVAL, reason });

describe("combineRoleVerdicts", () => {
  it("allow + deny allows", () => {
    const { evaluate } = engine({ a: ALLOW, b: deny() });
    const { verdict, decidingRole } = combineRoleVerdicts(["a", "b"], evaluate);
    expect(verdict.outcome).toBe(DecisionOutcome.ALLOW);
    expect(decidingRole).toBe("a");
  });

  it("deny + allow allows regardless of order", () => {
    const { evaluate } = engine({ a: deny(), b: ALLOW });
    const { verdict, decidingRole } = combineRoleVerdicts(["a", "b"], evaluate);
    expect(verdict.outcome).toBe(DecisionOutcome.ALLOW);
    expect(decidingRole).toBe("b");
  });

  it("approval + deny needs approval", () => {
    const { evaluate } = engine({ a: deny(), b: approval() });
    const { verdict, decidingRole } = combineRoleVerdicts(["a", "b"], evaluate);
    expect(verdict.outcome).toBe(DecisionOutcome.NEEDS_APPROVAL);
    expect(decidingRole).toBe("b");
  });

  it("allow beats needs approval: approval is not sticky", () => {
    const { evaluate } = engine({ a: approval(), b: ALLOW });
    const { verdict, decidingRole } = combineRoleVerdicts(["a", "b"], evaluate);
    expect(verdict.outcome).toBe(DecisionOutcome.ALLOW);
    expect(decidingRole).toBe("b");
  });

  it("short-circuits on the first allow", () => {
    const { evaluate, seen } = engine({ a: ALLOW, b: deny(), c: deny() });
    combineRoleVerdicts(["a", "b", "c"], evaluate);
    expect(seen).toEqual(["a"]);
  });

  it("credits the first allowing role, not the last", () => {
    const { evaluate } = engine({ a: deny(), b: ALLOW, c: ALLOW });
    expect(combineRoleVerdicts(["a", "b", "c"], evaluate).decidingRole).toBe("b");
  });

  it("all deny: denies, asks every role, no deciding role", () => {
    const { evaluate, seen } = engine({ a: deny("a said no"), b: deny("b said no") });
    const { verdict, decidingRole } = combineRoleVerdicts(["a", "b"], evaluate);
    expect(verdict.outcome).toBe(DecisionOutcome.DENY);
    expect(decidingRole).toBeNull();
    expect(seen).toEqual(["a", "b"]);
  });

  it("a single role returns its verdict verbatim", () => {
    const original = deny('Policy denied tool "refund"', { violations: ["args.amount <= 100"] });
    const { evaluate } = engine({ billing: original });
    const { verdict, decidingRole } = combineRoleVerdicts(["billing"], evaluate);
    expect(verdict).toBe(original);
    expect(decidingRole).toBeNull();
  });

  it("identical denials collapse to the first, verbatim", () => {
    const original = deny('Policy denied tool "refund"');
    const { evaluate } = engine({ a: original, b: deny('Policy denied tool "refund"') });
    expect(combineRoleVerdicts(["a", "b"], evaluate).verdict).toBe(original);
  });

  it("differing denials name every role and union violations", () => {
    const { evaluate } = engine({
      billing: deny("amount too high", { violations: ["args.amount <= 100"] }),
      support: deny("wrong currency", { violations: ["args.currency == 'USD'"] }),
    });
    const { verdict } = combineRoleVerdicts(["billing", "support"], evaluate);
    expect(verdict.reason).toBe(
      "denied for all roles [billing, support]: billing: amount too high; support: wrong currency",
    );
    expect(verdict.violations).toEqual(["args.amount <= 100", "args.currency == 'USD'"]);
  });

  it("keeps a unanimous hint and drops conflicting ones", () => {
    const same = { allowed_paths: ["docs/**"] };
    let { evaluate } = engine({
      a: deny("a", { hint: same }),
      b: deny("b", { hint: { ...same } }),
    });
    expect(combineRoleVerdicts(["a", "b"], evaluate).verdict.hint).toEqual(same);
    ({ evaluate } = engine({
      a: deny("a", { hint: { allowed_paths: ["docs/**"] } }),
      b: deny("b", { hint: { allowed_paths: ["src/**"] } }),
    }));
    expect(combineRoleVerdicts(["a", "b"], evaluate).verdict.hint).toBeNull();
  });

  it("bounds a merged reason to the platform cap, and says so", () => {
    const roles = Array.from({ length: MAX_EVALUATED_ROLES }, (_, i) => `role_${i}`);
    const { evaluate } = engine(
      Object.fromEntries(roles.map((r) => [r, deny(`${r}: ${"x".repeat(400)}`)])),
    );
    const { verdict } = combineRoleVerdicts(roles, evaluate);
    expect(verdict.reason.length).toBeLessThanOrEqual(MAX_REASON_CHARS);
    expect(verdict.reason).toContain("more roles");
  });

  it("[null] evaluates the default policy", () => {
    const { evaluate, seen } = engine({ "\0default": ALLOW });
    const { verdict, decidingRole } = combineRoleVerdicts([null], evaluate);
    expect(verdict.outcome).toBe(DecisionOutcome.ALLOW);
    expect(decidingRole).toBeNull();
    expect(seen).toEqual([null]);
  });

  it("rejects an empty role list, which would fail open", () => {
    expect(() => combineRoleVerdicts([], () => ALLOW)).toThrow(/at least one role/);
  });
});

interface Scenario {
  name: string;
  roles: string[];
  table: Record<string, VerdictInit & { failed_constraints?: string[] }>;
  resolved_roles: (string | null)[];
  asked: (string | null)[];
  combined: {
    outcome: string;
    reason: string;
    violations: string[];
    hint: unknown;
    failed_constraints: string[];
  };
  deciding_role: string | null;
}

const recorded = JSON.parse(
  readFileSync(join(import.meta.dirname, "data/py-combine.json"), "utf8"),
) as { scenarios: Scenario[] };

describe("combineRoleVerdicts: scenarios recorded with the Python SDK", () => {
  it.each(recorded.scenarios.map((s) => [s.name, s] as const))("%s", (_name, scenario) => {
    const asked: (string | null)[] = [];
    const evaluate = (role: string | null) => {
      asked.push(role);
      const spec = scenario.table[role ?? "default"];
      if (!spec) throw new Error(`no verdict for ${role}`);
      const { failed_constraints, ...init } = spec;
      return makeVerdict({
        ...init,
        ...(failed_constraints ? { failedConstraints: failed_constraints } : {}),
      });
    };
    const roles = resolveRoleSet(scenario.roles);
    expect(roles).toEqual(scenario.resolved_roles);
    const { verdict, decidingRole } = combineRoleVerdicts(roles, evaluate);
    expect(asked).toEqual(scenario.asked);
    expect(decidingRole).toBe(scenario.deciding_role);
    expect({
      outcome: verdict.outcome,
      reason: verdict.reason,
      violations: [...verdict.violations],
      hint: verdict.hint,
      failed_constraints: [...verdict.failedConstraints],
    }).toEqual(scenario.combined);
  });
});
