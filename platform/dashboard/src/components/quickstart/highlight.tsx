/**
 * highlight — colours the quickstart's snippets without changing a character of
 * them, with the policy editor's palette (dark): YAML through the same classifier
 * as the editor, Python through its Lezer grammar, shell and .env by line shape.
 */

import type { CSSProperties, ReactNode } from "react";
import { highlightCode, tagHighlighter, tags as t } from "@lezer/highlight";
import { parser as pythonParser } from "@lezer/python";

import { classifyYaml } from "@/components/PolicyEditor/syntax/classify";
import {
  DARK_PALETTE,
  styleProps,
} from "@/components/PolicyEditor/syntax/palette";
import {
  TOKEN_CLASSES,
  type TokenClass,
} from "@/components/PolicyEditor/syntax/tokens";

/** "text" is left as is (program output). */
export type CodeLang = "yaml" | "python" | "bash" | "env" | "text";

/** Lezer tag → policy token class. The class is carried as the tag's "class"
 * so the highlighter reports which token each run of text is. */
const PYTHON_TAGS = tagHighlighter([
  { tag: t.keyword, class: "key" },
  { tag: t.string, class: "str" },
  { tag: [t.comment, t.meta], class: "com" },
  { tag: t.function(t.variableName), class: "tool" },
]);

/** The class of a run of text, or undefined for plain ink. */
type Run = TokenClass | undefined;

/** Each token class as the inline style its spans carry, built once. */
const STYLE: Record<TokenClass, CSSProperties> = Object.fromEntries(
  TOKEN_CLASSES.map((cls) => [cls, styleProps(DARK_PALETTE[cls])]),
) as Record<TokenClass, CSSProperties>;

/** A token of text drawn in its palette style; plain ink stays unstyled. */
function span(text: string, cls: Run, key: number): ReactNode {
  if (!cls) return text;
  return (
    <span key={key} style={STYLE[cls]}>
      {text}
    </span>
  );
}

function yamlNodes(code: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const { from, to, cls } of classifyYaml(code)) {
    if (from > at) out.push(code.slice(at, from));
    out.push(span(code.slice(from, to), cls, out.length));
    at = to;
  }
  if (at < code.length) out.push(code.slice(at));
  return out;
}

function pythonNodes(code: string): ReactNode[] {
  const out: ReactNode[] = [];
  highlightCode(
    code,
    pythonParser.parse(code),
    PYTHON_TAGS,
    (text, cls) =>
      out.push(span(text, cls.split(" ").pop() as Run, out.length)),
    () => out.push("\n"),
  );
  return out;
}

/** Shell and .env: a whole-line `#` comment, a .env `KEY=`, a command word
 * (unless the line continues the last one with a trailing `\`) and its
 * `--flags`. Enough for the dialog's fixed snippets, not a shell grammar. */
function shellLines(code: string, lang: "bash" | "env"): ReactNode[] {
  const out: ReactNode[] = [];
  let continued = false;
  code.split("\n").forEach((line, i) => {
    if (i > 0) out.push("\n");
    if (/^\s*#/.test(line)) {
      out.push(span(line, "com", out.length));
      return;
    }
    if (lang === "env") {
      const kv = /^([A-Za-z_]\w*)(=.*)$/.exec(line);
      if (kv) out.push(span(kv[1], "key", out.length), kv[2]);
      else out.push(line);
      return;
    }
    line.split(/(\s+)/).forEach((word, j) => {
      if (j === 0 && word && !continued) {
        out.push(span(word, "tool", out.length));
      } else if (/^--?\w/.test(word)) {
        out.push(span(word, "key", out.length));
      } else {
        out.push(word);
      }
    });
    continued = /\\\s*$/.test(line);
  });
  return out;
}

/** `code` as highlighted nodes, ready to go inside a `<code>`. */
export function highlight(code: string, lang: CodeLang): ReactNode[] {
  if (lang === "text") return [code];
  if (lang === "yaml") return yamlNodes(code);
  if (lang === "python") return pythonNodes(code);
  return shellLines(code, lang);
}
