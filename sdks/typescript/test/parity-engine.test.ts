import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HEXGATE_PYTHON_REFERENCE } from "../src/index.js";
import { loadLocalBundle } from "../src/node.js";
import { loadParityCases, PARITY_FIXTURES, toWire } from "./helpers/expected.js";
import { FIXTURES, testPublicKey } from "./helpers/fixtures.js";

const publicKey = await testPublicKey();

for (const fixture of PARITY_FIXTURES) {
  const { generatedBy, cases } = await loadParityCases(fixture);
  const bundle = await loadLocalBundle(join(FIXTURES, fixture), { publicKey });

  describe(`${fixture}: per-role parity with the Python WASM engine`, () => {
    it("was recorded with the pinned Python version", () => {
      expect(generatedBy.hexgate).toBe(HEXGATE_PYTHON_REFERENCE);
    });

    for (const { input, expected } of cases) {
      if (input.ts_refuses) continue;
      for (const [role, want] of Object.entries(expected.per_role)) {
        it(`${input.name} [${role}]`, () => {
          const rego = bundle.policy().decide({
            role,
            tool: input.tool,
            args: input.args,
            ctx: input.ctx ?? {},
            run: input.run ?? {},
          });
          expect({
            allow: rego.allow,
            requires_approval: rego.requiresApproval,
            violations: [...rego.violations],
          }).toEqual(want.rego);

          const verdict = bundle.evaluate({
            role: role === "default" ? null : role,
            tool: input.tool,
            args: input.args,
            attributes: input.ctx ?? {},
            run: input.run ?? {},
          });
          expect(toWire(verdict)).toEqual(want.verdict);
        });
      }
    }
  });
}
