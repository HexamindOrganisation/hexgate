import { pyStrRepr } from "./pyrepr.js";

/**
 * Role-set normalisation. Port of `hexgate.runtime.roles`.
 *
 * N roles cost N engine invocations and the list comes from the caller.
 * Trimming can only narrow a permissive union, so the cap fails closed.
 */
export const MAX_EVALUATED_ROLES = 32;

function rejectBareString(roles: unknown): void {
  if (typeof roles === "string") {
    throw new TypeError(
      `roles must be a sequence of role names, not a bare str: ${pyStrRepr(roles)} (did you mean [${pyStrRepr(roles)}]?)`,
    );
  }
}

/**
 * De-duplicate by name, keeping the first occurrence and the caller's order
 * (order decides which role is credited with an allow). No cap and no
 * default: this is what a token attests.
 *
 * Rejects a bare string, which would otherwise iterate per character.
 */
export function distinctRoles(roles: Iterable<string>): string[] {
  rejectBareString(roles);
  const seen: string[] = [];
  for (const role of roles) {
    if (!seen.includes(role)) {
      seen.push(role);
    }
  }
  return seen;
}

export interface ResolveRoleSetOptions {
  /** Maximum number of roles evaluated. Defaults to `MAX_EVALUATED_ROLES`. */
  cap?: number;
  /** Called with (total, kept) when roles are dropped. */
  onTruncate?: (total: number, kept: number) => void;
}

/**
 * The sequence one decision evaluates: distinct, capped, never empty.
 * `[null]` stands for a caller with no roles and selects the `default` policy;
 * an empty list would leave the union nothing to fold.
 */
export function resolveRoleSet(
  roles: Iterable<string>,
  options: ResolveRoleSetOptions = {},
): (string | null)[] {
  const cap = options.cap ?? MAX_EVALUATED_ROLES;
  let distinct = distinctRoles(roles);
  if (distinct.length === 0) {
    return [null];
  }
  if (distinct.length > cap) {
    options.onTruncate?.(distinct.length, cap);
    distinct = distinct.slice(0, Math.max(cap, 0));
  }
  return distinct;
}
