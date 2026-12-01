/**
 * Tree-walk classifier for policy YAML. The YAML grammar tags every key and
 * scalar alike, so sections, tool names, role names and modes are told apart
 * here by where they sit: the key path above them, not their text.
 *
 * Mode values are found on any `mode:` pair, so the list-item form
 * (`- mode: allow`) and the flow form (`{ mode: allow }`) are caught the same
 * as the block form.
 */
import { parser } from "@lezer/yaml";
import type { Mode } from "@/lib/policy";
import { expressionSpans } from "./expressions";
import { roleClass, type Span, type TokenClass } from "./tokens";

type Node = ReturnType<typeof parser.parse>["topNode"];

/** Top-level keys of a policy file that are sections rather than structure. */
const SECTION_KEYS = new Set(["version", "boundary", "agents"]);

const MODE_CLASS: Record<Mode, TokenClass> = {
  allow: "allow",
  deny: "deny",
  approval_required: "appr",
};

function modeClassOf(text: string): TokenClass | undefined {
  const value = unquote(text);
  return Object.hasOwn(MODE_CLASS, value)
    ? MODE_CLASS[value as Mode]
    : undefined;
}

/** A scalar's text without one pair of matching quotes. */
function unquote(raw: string): string {
  const text = raw.trim();
  const quote = text[0];
  const quoted =
    text.length >= 2 &&
    (quote === '"' || quote === "'") &&
    text.at(-1) === quote;
  return quoted ? text.slice(1, -1) : text;
}

/** The text a constraint scalar holds, and where that text starts in the document. */
function expressionBody(cx: Ctx, node: Node): { text: string; from: number } {
  const raw = textOf(cx, node);
  if (node.name === "QuotedLiteral") {
    return { text: raw.slice(1, -1), from: node.from + 1 };
  }
  return { text: raw, from: node.from };
}

/** Scalars that hold a constraint expression under a `constraints` key. */
const EXPRESSION_SCALARS = new Set([
  "Literal",
  "QuotedLiteral",
  "BlockLiteral",
]);
const SCALARS = new Set(["Literal", "QuotedLiteral"]);

interface Ctx {
  text: string;
  out: Span[];
}

/** Coloured spans of a policy YAML document, sorted by position. */
export function classifyYaml(text: string): Span[] {
  const cx: Ctx = { text, out: [] };
  walk(parser.parse(text).topNode, [], cx);
  return cx.out.sort((a, b) => a.from - b.from);
}

function emit(cx: Ctx, node: Node, cls: TokenClass) {
  cx.out.push({ from: node.from, to: node.to, cls });
}

function textOf(cx: Ctx, node: Node): string {
  return cx.text.slice(node.from, node.to);
}

/** A mapping key's text, without the quotes a quoted key carries. */
function keyName(cx: Ctx, key: Node): string {
  return textOf(cx, key)
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2");
}

/** `keys` holds the names of the enclosing mapping keys, outermost first. */
function walk(node: Node, keys: string[], cx: Ctx) {
  switch (node.name) {
    case "Comment":
      emit(cx, node, "com");
      return;
    case "QuotedLiteral":
      emit(cx, node, "str");
      return;
    case "Pair":
      pair(node, keys, cx);
      return;
    case "Item":
      item(node, keys, cx);
      return;
    default:
      children(node, keys, cx);
  }
}

function children(node: Node, keys: string[], cx: Ctx) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    walk(child, keys, cx);
  }
}

function keyClass(key: string, keys: string[]): TokenClass {
  const parent = keys.at(-1);
  if (keys.length === 0 && SECTION_KEYS.has(key)) return "sec";
  if (parent === "tools") return "tool";
  if (parent === "roles") return roleClass(key);
  return "key";
}

function pair(node: Node, keys: string[], cx: Ctx) {
  const keyNode = node.firstChild;
  if (!keyNode || keyNode.name !== "Key") {
    children(node, keys, cx);
    return;
  }
  const key = keyName(cx, keyNode);
  emit(cx, keyNode, keyClass(key, keys));
  for (let value = keyNode.nextSibling; value; value = value.nextSibling) {
    if (value.name === ":") continue;
    const isScalar = value.name === "Literal" || value.name === "QuotedLiteral";
    const modeClass =
      key === "mode" && isScalar ? modeClassOf(textOf(cx, value)) : undefined;
    if (modeClass) emit(cx, value, modeClass);
    else walk(value, [...keys, key], cx);
  }
}

/** A sequence entry (`- x`, or `x` inside `[ ... ]`); its owner is the enclosing key. */
function item(node: Node, keys: string[], cx: Ctx) {
  const owner = keys.at(-1);
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (owner === "constraints" && EXPRESSION_SCALARS.has(child.name)) {
      const { text, from } = expressionBody(cx, child);
      cx.out.push(...expressionSpans(text, from));
    } else if (owner === "inherits" && SCALARS.has(child.name)) {
      emit(cx, child, roleClass(unquote(textOf(cx, child))));
    } else if (owner === "import" && child.name === "Literal") {
      emit(cx, child, "str");
    } else {
      walk(child, keys, cx);
    }
  }
}
