import { DecisionOutcome, makeVerdict, type Verdict } from "./decision.js";
import { pyStrRepr } from "./pyrepr.js";
import type { RegoVerdict } from "./wasm.js";

/**
 * Map a raw `RegoVerdict` onto an engine-agnostic `Verdict`. Port of
 * `hexgate.security.policy.verdict_from_rego`: same outcomes, same reasons.
 */
export function verdictFromRego(rego: RegoVerdict, toolName: string, role: string): Verdict {
  if (rego.allow) {
    return makeVerdict({ outcome: DecisionOutcome.ALLOW });
  }
  if (rego.requiresApproval) {
    return makeVerdict({
      outcome: DecisionOutcome.NEEDS_APPROVAL,
      reason: `Policy requires approval for tool "${toolName}"`,
    });
  }
  if (rego.violations.length > 0) {
    return makeVerdict({
      outcome: DecisionOutcome.DENY,
      reason: `Policy denied tool "${toolName}": ${rego.violations.join("; ")}`,
      violations: rego.violations,
      failedConstraints: rego.violations,
    });
  }
  return makeVerdict({
    outcome: DecisionOutcome.DENY,
    reason: `Policy denied tool "${toolName}" (no allow rule matched for role=${pyStrRepr(role)})`,
  });
}
