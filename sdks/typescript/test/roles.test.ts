// Port of hexgate tests/runtime/test_roles.py.
import { describe, expect, it } from "vitest";
import { distinctRoles, MAX_EVALUATED_ROLES, resolveRoleSet } from "../src/index.js";

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `role_${i}`);

describe("distinctRoles", () => {
  it("preserves the caller's order", () => {
    expect(distinctRoles(["support", "billing", "auditor"])).toEqual([
      "support",
      "billing",
      "auditor",
    ]);
  });

  it("drops repeats, keeping the first", () => {
    expect(distinctRoles(["billing", "support", "billing"])).toEqual(["billing", "support"]);
  });

  it("of nothing is empty", () => {
    expect(distinctRoles([])).toEqual([]);
  });

  it("does not cap", () => {
    const roles = numbered(MAX_EVALUATED_ROLES + 10);
    expect(distinctRoles(roles)).toEqual(roles);
  });

  it("rejects a bare string and suggests the fix", () => {
    expect(() => distinctRoles("admin" as unknown as string[])).toThrow(TypeError);
    expect(() => distinctRoles("admin" as unknown as string[])).toThrow(
      "not a bare str: 'admin' (did you mean ['admin']?)",
    );
  });

  it("accepts other iterables", () => {
    function* gen() {
      yield "billing";
      yield "billing";
    }
    expect(distinctRoles(new Set(["billing", "support"]))).toEqual(["billing", "support"]);
    expect(distinctRoles(gen())).toEqual(["billing"]);
  });
});

describe("resolveRoleSet", () => {
  it("deduplicates in order", () => {
    expect(resolveRoleSet(["billing", "support", "billing"])).toEqual(["billing", "support"]);
  });

  it("no roles evaluates the default policy", () => {
    expect(resolveRoleSet([])).toEqual([null]);
  });

  it("caps the role count, keeping the head", () => {
    const resolved = resolveRoleSet(numbered(MAX_EVALUATED_ROLES + 5));
    expect(resolved).toHaveLength(MAX_EVALUATED_ROLES);
    expect(resolved[0]).toBe("role_0");
    expect(resolved.at(-1)).toBe(`role_${MAX_EVALUATED_ROLES - 1}`);
  });

  it("reports truncation to the caller, and only then", () => {
    const seen: [number, number][] = [];
    const onTruncate = (total: number, kept: number) => seen.push([total, kept]);
    resolveRoleSet(["billing"], { onTruncate });
    expect(seen).toEqual([]);
    resolveRoleSet(numbered(MAX_EVALUATED_ROLES + 3), { onTruncate });
    expect(seen).toEqual([[MAX_EVALUATED_ROLES + 3, MAX_EVALUATED_ROLES]]);
  });

  it("counts distinct roles against the cap", () => {
    expect(resolveRoleSet(Array(MAX_EVALUATED_ROLES + 10).fill("billing"))).toEqual(["billing"]);
  });

  it("honours an explicit cap", () => {
    expect(resolveRoleSet(["a", "b", "c"], { cap: 2 })).toEqual(["a", "b"]);
  });

  it("is idempotent", () => {
    const once = resolveRoleSet(["billing", "support"]);
    expect(resolveRoleSet(once.filter((r): r is string => r !== null))).toEqual(once);
  });

  it("rejects a bare string", () => {
    expect(() => resolveRoleSet("admin" as unknown as string[])).toThrow("not a bare str");
  });
});
