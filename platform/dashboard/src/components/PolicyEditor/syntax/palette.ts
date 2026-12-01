/**
 * The policy syntax palette: one style per token class, for a light and a dark
 * ground. Colour marks meaning; weight is the second cue (bold for mode values,
 * role and tool names, deny the heaviest and underlined, approval bold on a pill).
 */
import type { TokenClass } from "./tokens";

interface TokenStyle {
  color: string;
  weight?: 400 | 700 | 800;
  italic?: boolean;
  underline?: boolean;
  /** Pill behind the text (approval only). */
  background?: string;
}

export type Palette = Record<TokenClass, TokenStyle>;

/** Ink for plain text (literals, operators, consts.* references). */
export const LIGHT_INK = "#292524";
export const DARK_INK = "#e5e7eb";

export const LIGHT_PALETTE: Palette = {
  sec: { color: "#111827", weight: 700 },
  key: { color: "#675a7c", weight: 400 },
  tool: { color: "#1e3a8a", weight: 700 },
  str: { color: "#075985", weight: 400 },
  com: { color: "#6b7280", italic: true, weight: 400 },
  allow: { color: "#15803d", weight: 700 },
  deny: { color: "#b91c1c", weight: 800, underline: true },
  appr: { color: "#1f2937", weight: 800, background: "#eddbcf" },
  "ns-args": { color: "#c2410c", weight: 400 },
  "ns-ctx": { color: "#0f766e", weight: 400 },
  "ns-run": { color: "#713f12", weight: 400 },
  "ns-usage": { color: "#be185d", weight: 400 },
  "role-viewer": { color: "#57534e", weight: 700 },
  "role-operator": { color: "#6d28d9", weight: 700 },
  "role-admin": { color: "#a21caf", weight: 700 },
  // Fallback slots for any other role name (bold). Each is at least 4.5:1 on
  // the editor ground and kept apart from the pinned roles, namespaces and
  // outcome colours under protan/deutan simulation.
  "role-slot-0": { color: "#151a79", weight: 700 },
  "role-slot-1": { color: "#154779", weight: 700 },
  "role-slot-2": { color: "#7a002b", weight: 700 },
  "role-slot-3": { color: "#0e7581", weight: 700 },
  "role-slot-4": { color: "#2313ae", weight: 700 },
  "role-slot-5": { color: "#218326", weight: 700 },
};

export const DARK_PALETTE: Palette = {
  sec: { color: "#f3f4f6", weight: 700 },
  key: { color: "#9d94b2", weight: 400 },
  tool: { color: "#60a5fa", weight: 700 },
  str: { color: "#67e8f9", weight: 400 },
  com: { color: "#7c8594", italic: true, weight: 400 },
  allow: { color: "#86efac", weight: 700 },
  deny: { color: "#f87171", weight: 800, underline: true },
  appr: { color: "#e5e7eb", weight: 800, background: "#3e2d12" },
  "ns-args": { color: "#fdba74", weight: 400 },
  "ns-ctx": { color: "#2dd4bf", weight: 400 },
  "ns-run": { color: "#fef08a", weight: 400 },
  "ns-usage": { color: "#f9a8d4", weight: 400 },
  "role-viewer": { color: "#bef264", weight: 700 },
  "role-operator": { color: "#c4b5fd", weight: 700 },
  "role-admin": { color: "#e879f9", weight: 700 },
  "role-slot-0": { color: "#a85af6", weight: 700 },
  "role-slot-1": { color: "#f391a9", weight: 700 },
  "role-slot-2": { color: "#e774d5", weight: 700 },
  "role-slot-3": { color: "#ff7c5c", weight: 700 },
  "role-slot-4": { color: "#f8ffb8", weight: 700 },
  "role-slot-5": { color: "#ffff52", weight: 700 },
};

/** The inline style a token class gets (quickstart spans, editor CSS). */
export function styleProps(style: TokenStyle) {
  return {
    color: style.color,
    fontWeight: style.weight,
    fontStyle: style.italic ? "italic" : undefined,
    textDecoration: style.underline ? "underline" : undefined,
    textUnderlineOffset: style.underline ? "2px" : undefined,
    backgroundColor: style.background,
    padding: style.background ? "0 4px" : undefined,
    borderRadius: style.background ? "4px" : undefined,
  };
}
