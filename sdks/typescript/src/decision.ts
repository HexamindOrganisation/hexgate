/** Authorization outcome, with the Python SDK's wire values. */
export const DecisionOutcome = {
  ALLOW: "allow",
  DENY: "deny",
  NEEDS_APPROVAL: "needs_approval",
} as const;
export type DecisionOutcome = (typeof DecisionOutcome)[keyof typeof DecisionOutcome];

/**
 * Engine-agnostic result of evaluating one tool call. Port of
 * `hexgate.security.decision.Verdict`.
 */
export interface Verdict {
  readonly outcome: DecisionOutcome;
  readonly reason: string;
  /** Raw constraint strings the call violated (WASM engine). */
  readonly violations: readonly string[];
  /** Machine-readable hint on a path denial (pydantic engine only). */
  readonly hint: Readonly<Record<string, unknown>> | null;
  /** Source of every constraint the call failed. Never shown to the model. */
  readonly failedConstraints: readonly string[];
}

export interface VerdictInit {
  outcome: DecisionOutcome;
  reason?: string;
  violations?: readonly string[];
  hint?: Readonly<Record<string, unknown>> | null;
  failedConstraints?: readonly string[];
}

/** Build a frozen `Verdict`, with the Python dataclass defaults. */
export function makeVerdict(init: VerdictInit): Verdict {
  return Object.freeze({
    outcome: init.outcome,
    reason: init.reason ?? "",
    violations: Object.freeze([...(init.violations ?? [])]),
    hint: init.hint ?? null,
    failedConstraints: Object.freeze([...(init.failedConstraints ?? [])]),
  });
}

export function isAllowed(verdict: Verdict): boolean {
  return verdict.outcome === DecisionOutcome.ALLOW;
}
