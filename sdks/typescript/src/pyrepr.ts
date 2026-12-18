// Characters Python's str.isprintable() rejects: other (C*), line and
// paragraph separators, and every space separator except the ASCII space.
const NON_PRINTABLE = /\p{C}|\p{Zl}|\p{Zp}|(?! )\p{Zs}/u;

function escapeChar(ch: string, quote: string): string {
  switch (ch) {
    case "\\":
      return "\\\\";
    case "\n":
      return "\\n";
    case "\r":
      return "\\r";
    case "\t":
      return "\\t";
    case quote:
      return `\\${quote}`;
  }
  if (!NON_PRINTABLE.test(ch)) {
    return ch;
  }
  const code = ch.codePointAt(0) ?? 0;
  if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
  if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
  return `\\U${code.toString(16).padStart(8, "0")}`;
}

/**
 * Python's `repr()` of a str, so messages that embed `{role!r}` match the
 * Python SDK byte for byte.
 */
export function pyStrRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    out += escapeChar(ch, quote);
  }
  return out + quote;
}
