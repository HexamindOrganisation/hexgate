import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Verdict } from "../../src/index.js";
import { FIXTURES } from "./fixtures.js";

export interface ExpectedVerdict {
  outcome: string;
  reason: string;
  violations: string[];
  hint: Record<string, unknown> | null;
  failed_constraints: string[];
}

export interface ExpectedCase {
  name: string;
  resolved_roles: (string | null)[];
  per_role: Record<
    string,
    {
      rego: { allow: boolean; requires_approval: boolean; violations: string[] };
      verdict: ExpectedVerdict;
    }
  >;
  combined: ExpectedVerdict;
  deciding_role: string | null;
  /** What the Python pydantic engine decided on the same case. */
  pydantic: { outcome: string; deciding_role: string | null; engines_agree: boolean };
}

export interface CaseInput {
  name: string;
  roles: string[];
  tool: string;
  args: Record<string, unknown>;
  ctx?: Record<string, unknown>;
  run?: Record<string, unknown>;
  /** The Python engines disagree here (an open hexgate issue). */
  known_engine_divergence?: string;
  /** The TS SDK cannot represent this input, so it refuses to decide. */
  ts_refuses?: string;
}

/** Every fixture directory holding a compiled policy and parity cases. */
export const PARITY_FIXTURES = ["refund_order", "multi_role", "constraints"] as const;

/** Cases and the Python SDK's recorded decisions for a fixture, zipped. */
export async function loadParityCases(fixture: string) {
  const dir = join(FIXTURES, fixture);
  const inputs = JSON.parse(await readFile(join(dir, "cases.json"), "utf8")) as CaseInput[];
  const expected = JSON.parse(await readFile(join(dir, "expected.json"), "utf8")) as {
    generated_by: { hexgate: string };
    results: ExpectedCase[];
  };
  if (inputs.length !== expected.results.length) {
    throw new Error(`${fixture}: cases.json and expected.json are out of sync; run pnpm fixtures`);
  }
  return {
    generatedBy: expected.generated_by,
    cases: inputs.map((input, i) => ({ input, expected: expected.results[i] as ExpectedCase })),
  };
}

/** A TS verdict in the wire shape expected.json records. */
export function toWire(verdict: Verdict): ExpectedVerdict {
  return {
    outcome: verdict.outcome,
    reason: verdict.reason,
    violations: [...verdict.violations],
    hint: verdict.hint as Record<string, unknown> | null,
    failed_constraints: [...verdict.failedConstraints],
  };
}
