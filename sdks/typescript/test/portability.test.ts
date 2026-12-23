import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "../src");

describe("portable core", () => {
  // `@hexgate/sdk` must run where Node modules do not exist (edge runtimes,
  // browsers): only the `@hexgate/sdk/node` entry may import them.
  it("imports no Node module outside src/node.ts", async () => {
    const files = (await readdir(SRC)).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".d.ts") && name !== "node.ts",
    );
    for (const name of files) {
      // Comments may name Node APIs (`process.env`); only code counts.
      const text = (await readFile(join(SRC, name), "utf8"))
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(text, `src/${name} imports a Node module`).not.toMatch(/from\s+["']node:/);
      expect(text, `src/${name} uses a Node global`).not.toMatch(/\b(Buffer|process)\./);
    }
  });
});
