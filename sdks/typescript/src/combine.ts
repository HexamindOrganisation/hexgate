import { DecisionOutcome, makeVerdict, type Verdict } from "./decision.js";

/**
 * Permissive union over one caller's roles. Port of
 * `combine_role_verdicts` and `_merge_denials` from
 * `hexgate.security.decision`.
 */

/** Over the platform's `DecisionEvent.reason` limit the audit event is lost. */
export const MAX_REASON_CHARS = 4096;

/** Result of `combineRoleVerdicts`. */
export interface CombinedVerdict {
  verdict: Verdict;
  /** Role that decided an allow or an approval; null when every role denied. */
  decidingRole: string | null;
}

// Python's == on JSON-like values: deep, and booleans equal 0 and 1.
function pyEquals(a: unknown, b: unknown): boolean {
  const numeric = (v: unknown) => typeof v === "number" || typeof v === "boolean";
  if (numeric(a) && numeric(b)) return Number(a) === Number(b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return a === b;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => pyEquals(item, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every(
      (key) =>
        Object.hasOwn(b, key) &&
        pyEquals((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

// Dataclass equality of two verdicts.
function sameVerdict(a: Verdict, b: Verdict): boolean {
  return (
    a.outcome === b.outcome &&
    a.reason === b.reason &&
    pyEquals(a.violations, b.violations) &&
    pyEquals(a.hint, b.hint) &&
    pyEquals(a.failedConstraints, b.failedConstraints)
  );
}

// Python measures and slices str by code point, not by UTF-16 unit.
const charLength = (text: string) => [...text].length;
const charSlice = (text: string, end: number) => [...text].slice(0, end).join("");

function union(seqs: Iterable<readonly string[]>): string[] {
  const seen = new Set<string>();
  for (const seq of seqs) {
    for (const item of seq) seen.add(item);
  }
  return [...seen];
}

/**
 * Join clauses under `MAX_REASON_CHARS`, dropping whole clauses and saying
 * how many: a truncation that hides itself is worse than a short reason.
 */
function boundedReason(header: string, clauses: readonly string[]): string {
  const reason = clauses.length > 0 ? `${header}: ${clauses.join("; ")}` : header;
  if (charLength(reason) <= MAX_REASON_CHARS) {
    return reason;
  }
  const kept: string[] = [];
  for (const clause of clauses) {
    const candidate = [...kept, clause];
    const suffix = ` (+${clauses.length - candidate.length} more roles)`;
    if (charLength(`${header}: ${candidate.join("; ")}${suffix}`) > MAX_REASON_CHARS) {
      break;
    }
    kept.push(clause);
  }
  const dropped = clauses.length - kept.length;
  if (kept.length === 0) {
    return charSlice(`${header} (+${dropped} more roles)`, MAX_REASON_CHARS);
  }
  return `${header}: ${kept.join("; ")} (+${dropped} more roles)`;
}

/**
 * Fold every role's denial into one. Identical denials collapse to the
 * first, verbatim. Otherwise the reason names each role's cause, violations
 * are unioned, and the hint survives only if every role gave the same one.
 */
export function mergeDenials(denials: readonly (readonly [string | null, Verdict])[]): Verdict {
  const first = denials[0]?.[1];
  if (first === undefined) {
    throw new RangeError("mergeDenials needs at least one denial");
  }
  const verdicts = denials.map(([, verdict]) => verdict);
  if (verdicts.slice(1).every((other) => sameVerdict(other, first))) {
    return first;
  }

  const named = denials.flatMap(([role]) => (role === null ? [] : [role]));
  const header = named.length > 0 ? `denied for all roles [${named.join(", ")}]` : "denied";
  const clauses = denials
    .filter(([, verdict]) => verdict.reason)
    .map(([role, verdict]) => `${role || "default"}: ${verdict.reason}`);

  const hintAgreed = verdicts.slice(1).every((v) => pyEquals(v.hint, first.hint));
  return makeVerdict({
    outcome: DecisionOutcome.DENY,
    reason: boundedReason(header, clauses),
    violations: union(verdicts.map((v) => v.violations)),
    hint: hintAgreed ? first.hint : null,
    failedConstraints: union(verdicts.map((v) => v.failedConstraints)),
  });
}

/**
 * Permissive union over one caller's roles: ALLOW > NEEDS_APPROVAL > DENY.
 * The first allowing role wins and the remaining roles are not evaluated.
 * Approval is not sticky: one role allowing outright removes another's gate.
 *
 * `roles` must not be empty: pass `[null]` (see `resolveRoleSet`) to evaluate
 * the default policy, since an empty list would fail open.
 */
export function combineRoleVerdicts(
  roles: readonly (string | null)[],
  evaluate: (role: string | null) => Verdict,
): CombinedVerdict {
  if (roles.length === 0) {
    throw new RangeError(
      "combineRoleVerdicts needs at least one role; pass [null] to evaluate the default policy (an empty list would fail open)",
    );
  }

  let approval: CombinedVerdict | null = null;
  const denials: [string | null, Verdict][] = [];
  for (const role of roles) {
    const verdict = evaluate(role);
    if (verdict.outcome === DecisionOutcome.ALLOW) {
      return { verdict, decidingRole: role };
    }
    if (verdict.outcome === DecisionOutcome.NEEDS_APPROVAL) {
      approval ??= { verdict, decidingRole: role };
    } else {
      denials.push([role, verdict]);
    }
  }
  return approval ?? { verdict: mergeDenials(denials), decidingRole: null };
}
