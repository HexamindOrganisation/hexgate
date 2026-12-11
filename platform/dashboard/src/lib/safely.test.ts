import { afterEach, describe, expect, it, vi } from "vitest";

import { safely } from "./safely";

describe("safely", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives what the function returns", () => {
    expect(safely("Adding", () => 1 + 1, 0)).toBe(2);
  });

  it("gives the fallback when it throws, and logs what failed", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("boom");
    expect(
      safely(
        "Placing",
        () => {
          throw boom;
        },
        null,
      ),
    ).toBeNull();
    expect(log).toHaveBeenCalledWith(
      "Placing failed; carrying on without it",
      boom,
    );
  });
});
