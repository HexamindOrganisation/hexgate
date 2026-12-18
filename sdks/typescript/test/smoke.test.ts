import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HEXGATE_PYTHON_REFERENCE } from "../src/index.js";

const PYPROJECT = resolve(import.meta.dirname, "../../../pyproject.toml");

describe("package", () => {
  // The fixtures record the Python SDK version that produced them, and
  // parity-engine checks they match this constant. Comparing it with the
  // monorepo's pyproject closes the chain: a Python release that is not
  // followed here fails the build instead of drifting silently.
  it("pins the Python SDK version of this repository", async () => {
    const pyproject = await readFile(PYPROJECT, "utf8");
    const version = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
    expect(version, `no version in ${PYPROJECT}`).toBeDefined();
    expect(
      HEXGATE_PYTHON_REFERENCE,
      `the Python SDK is at ${version}: run \`pnpm fixtures\`, then set HEXGATE_PYTHON_REFERENCE in src/index.ts`,
    ).toBe(version);
  });
});
