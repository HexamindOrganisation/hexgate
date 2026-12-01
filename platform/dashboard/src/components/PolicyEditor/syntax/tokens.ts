/**
 * The token classes the policy YAML highlighter emits, and the span shape
 * shared by the editor decorations and the quickstart's read-only snippets.
 */

export const ROLE_SLOT_CLASSES = [
  "role-slot-0",
  "role-slot-1",
  "role-slot-2",
  "role-slot-3",
  "role-slot-4",
  "role-slot-5",
] as const;

/** Every token class, in one list: the palette and the CSS are both built from it. */
export const TOKEN_CLASSES = [
  "sec",
  "key",
  "tool",
  "str",
  "com",
  "allow",
  "deny",
  "appr",
  "ns-args",
  "ns-ctx",
  "ns-run",
  "ns-usage",
  "role-viewer",
  "role-operator",
  "role-admin",
  ...ROLE_SLOT_CLASSES,
] as const;

export type TokenClass = (typeof TOKEN_CLASSES)[number];
type RoleSlotClass = (typeof ROLE_SLOT_CLASSES)[number];
export type RoleClass =
  | "role-viewer"
  | "role-operator"
  | "role-admin"
  | RoleSlotClass;

export interface Span {
  from: number;
  to: number;
  cls: TokenClass;
}

const PINNED_ROLES: ReadonlyMap<string, RoleClass> = new Map([
  ["viewer", "role-viewer"],
  ["operator", "role-operator"],
  ["admin", "role-admin"],
]);

/** djb2 over UTF-16 code units, as an unsigned 32-bit integer. */
function djb2(name: string): number {
  let hash = 5381;
  for (let i = 0; i < name.length; i++) {
    hash = (Math.imul(hash, 33) ^ name.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/** The colour class for a role name: the three pinned roles, else a hashed slot. */
export function roleClass(name: string): RoleClass {
  const pinned = PINNED_ROLES.get(name);
  if (pinned) return pinned;
  return ROLE_SLOT_CLASSES[djb2(name) % ROLE_SLOT_CLASSES.length];
}

/** The CSS class a token class is styled by in the CodeMirror theme. */
export function tokenClassName(cls: TokenClass): string {
  return `cm-pol-${cls}`;
}
