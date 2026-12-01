/**
 * Colours inside a constraint scalar (a plain or `>-` folded line such as
 * `args.replicas <= 10`): the five namespaces and quoted strings. Everything
 * else in the expression, consts.* references included, stays ink.
 */
import type { Span, TokenClass } from "./tokens";

const NAMESPACE_CLASS: Record<string, TokenClass> = {
  args: "ns-args",
  ctx: "ns-ctx",
  run: "ns-run",
  agent_usage: "ns-usage",
  user_usage: "ns-usage",
};

// Quoted strings are matched first so a namespace spelled inside them stays a string.
const EXPRESSION_TOKEN = new RegExp(
  `("[^"\\n]*"|'[^'\\n]*')|\\b(${Object.keys(NAMESPACE_CLASS).join("|")})\\.\\w+(?:\\.\\w+)*`,
  "g",
);

/** Spans for the expression text `text`, which starts at document offset `offset`. */
export function expressionSpans(text: string, offset: number): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(EXPRESSION_TOKEN)) {
    const from = offset + (match.index ?? 0);
    const to = from + match[0].length;
    const cls: TokenClass | undefined = match[1]
      ? "str"
      : NAMESPACE_CLASS[match[2]];
    if (cls) spans.push({ from, to, cls });
  }
  return spans;
}
