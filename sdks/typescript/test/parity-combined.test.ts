import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WasmEvalError } from "../src/index.js";
import { loadLocalBundle } from "../src/node.js";
import { loadParityCases, PARITY_FIXTURES, toWire } from "./helpers/expected.js";
import { FIXTURES, testPublicKey } from "./helpers/fixtures.js";

const publicKey = await testPublicKey();

for (const fixture of PARITY_FIXTURES) {
  const { cases } = await loadParityCases(fixture);
  const bundle = await loadLocalBundle(join(FIXTURES, fixture), { publicKey });
  const decide = (input: (typeof cases)[number]["input"]) =>
    bundle.evaluateRoles({
      roles: input.roles,
      tool: input.tool,
      args: input.args,
      attributes: input.ctx ?? {},
      run: input.run ?? {},
    });

  describe(`${fixture}: combined decisions match the Python SDK`, () => {
    for (const { input, expected } of cases) {
      if (input.ts_refuses) {
        it(`refused by the TS SDK: ${input.name}`, () => {
          // Python decides this case; the TS SDK cannot read the input
          // faithfully, so it must fail closed rather than decide.
          expect(() => decide(input)).toThrow(WasmEvalError);
        });
        continue;
      }
      it(input.name, () => {
        const decision = decide(input);
        expect(decision.evaluatedRoles).toEqual(expected.resolved_roles);
        expect(decision.decidingRole).toBe(expected.deciding_role);
        expect(toWire(decision.verdict)).toEqual(expected.combined);
      });
    }
  });

  describe(`${fixture}: the Python engines disagree only where an issue says so`, () => {
    for (const { input, expected } of cases) {
      it(input.name, () => {
        expect(expected.pydantic.engines_agree).toBe(input.known_engine_divergence === undefined);
      });
    }
  });
}
