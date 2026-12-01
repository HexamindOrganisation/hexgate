import { describe, expect, it } from "vitest";

import { ROLE_SLOT_CLASSES, roleClass } from "./tokens";

describe("roleClass", () => {
  it("happy path: pinned role names keep their own class", () => {
    expect(roleClass("viewer")).toBe("role-viewer");
    expect(roleClass("operator")).toBe("role-operator");
    expect(roleClass("admin")).toBe("role-admin");
  });

  it("when a name is not pinned then it hashes to its fallback slot", () => {
    expect(roleClass("support")).toBe("role-slot-0");
    expect(roleClass("auditor")).toBe("role-slot-1");
    expect(roleClass("reviewer")).toBe("role-slot-4");
  });

  it("when the name is a prototype key then it still gets a slot", () => {
    expect(ROLE_SLOT_CLASSES).toContain(roleClass("constructor"));
  });
});
