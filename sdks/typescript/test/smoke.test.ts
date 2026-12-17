import { describe, expect, it } from "vitest";
import { HEXGATE_PYTHON_REFERENCE } from "../src/index.js";

describe("package", () => {
  it("pins the Python reference version", () => {
    expect(HEXGATE_PYTHON_REFERENCE).toBe("0.3.4");
  });
});
