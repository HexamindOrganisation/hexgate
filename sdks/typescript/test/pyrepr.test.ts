import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pyStrRepr } from "../src/pyrepr.js";

// Recorded with CPython 3.13: [value, repr(value)].
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "data/py-repr.json"), "utf8")) as [
  string,
  string,
][];

describe("pyStrRepr", () => {
  it.each(cases)("repr(%j)", (value, expected) => {
    expect(pyStrRepr(value)).toBe(expected);
  });
});
