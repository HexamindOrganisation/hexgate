/**
 * Adapter between the server's `PolicyValidationError` payload and
 * CodeMirror's `Diagnostic` shape (used by `@codemirror/lint` for inline
 * gutter markers + hover tooltips).
 *
 * Server-side errors carry `line: number | null`. Errors without a line
 * (e.g. "role X is referenced but not defined" — a whole-document concern)
 * can't be anchored to a position in the editor; we drop them here and
 * leave the existing error list above the editor to surface them.
 */
import type { Diagnostic } from "@codemirror/lint";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import type { PolicyValidationError } from "@/lib/api";

export function toCodemirrorDiagnostics(
  state: EditorState,
  errors: PolicyValidationError[],
): Diagnostic[] {
  const total = state.doc.lines;
  return errors
    .filter(
      (e): e is PolicyValidationError & { line: number } =>
        typeof e.line === "number" && e.line >= 1,
    )
    .map((err) => {
      // Clamp out-of-range lines (validator may return a line that no
      // longer exists if the user typed since) to the last line.
      const lineNo = Math.min(err.line, total);
      const line = state.doc.line(lineNo);
      // From the first character, so the underline sits on the code and not
      // on the indentation before it.
      const indent = line.text.length - line.text.trimStart().length;
      const message = err.role ? `${err.role}: ${err.message}` : err.message;
      return {
        from: Math.min(line.from + indent, line.to),
        to: line.to,
        // A lint keeps its own severity: a warning reads as one, not red.
        severity: err.severity ?? "error",
        message,
        renderMessage: () => messageWithCopy(message),
      } satisfies Diagnostic;
    });
}

// ——— A copy button beside each message ———

type IconNode = [string, Record<string, string>][];

// Lucide's `copy` and `check` (as lucide-react draws them), built without
// React: the tooltip is CodeMirror's own DOM.
const COPY_ICON: IconNode = [
  ["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }],
  ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }],
];
const CHECK_ICON: IconNode = [["path", { d: "M20 6 9 17l-5-5" }]];

const COPY_LABEL = "Copy the message";
// As `useCopy` (lib/use-copy.ts): brief on success, longer on a failure,
// the one worth reading.
const COPIED_MS = 1200;
const FAILED_MS = COPIED_MS * 4;

function icon(nodes: IconNode): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const attrs: Record<string, string> = {
    width: "12",
    height: "12",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  for (const [tag, props] of nodes) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(props)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}

/** A diagnostic's message, with a button that copies its text. */
export function messageWithCopy(text: string): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "cm-diagnosticWithCopy";
  const message = document.createElement("span");
  message.textContent = text;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "cm-diagnosticCopy";
  button.title = COPY_LABEL;
  button.setAttribute("aria-label", COPY_LABEL);
  button.append(icon(COPY_ICON));
  let timer: number | undefined;
  // Keep the editor's focus and selection: the click is on the tooltip.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    let copied = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      copied = false;
    }
    button.replaceChildren(icon(copied ? CHECK_ICON : COPY_ICON));
    button.title = copied ? "Copied" : "Copy failed";
    window.clearTimeout(timer);
    timer = window.setTimeout(
      () => {
        button.replaceChildren(icon(COPY_ICON));
        button.title = COPY_LABEL;
      },
      copied ? COPIED_MS : FAILED_MS,
    );
  });
  wrap.append(message, button);
  return wrap;
}

/** CodeMirror's info marker in the gutter is a blue square, outlined in this;
 * its info underline and tooltip border are grey. One level, one colour: the
 * marker's blue for all three. */
export const LINT_INFO_COLOR = "#77e";

// The wavy underline CodeMirror draws (its `underline()`), in another colour.
const infoUnderline = `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="6" height="3">${encodeURIComponent(
  `<path d="m0 2.5 l2 -1.5 l1 0 l2 1.5 l1 0" stroke="${LINT_INFO_COLOR}" fill="none" stroke-width=".7"/>`,
)}</svg>')`;

/** The info underline and tooltip border in the info marker's blue. A
 * theme, not a base theme, so it wins over the lint package's own. */
export const lintInfoTheme = EditorView.theme({
  ".cm-lintRange-info": { backgroundImage: infoUnderline },
  ".cm-diagnostic-info": { borderLeft: `5px solid ${LINT_INFO_COLOR}` },
});

/** The copy button's look: quiet until hovered, in the dashboard's tokens. */
export const diagnosticCopyTheme = EditorView.baseTheme({
  ".cm-diagnosticCopy": {
    display: "inline-flex",
    alignItems: "center",
    verticalAlign: "middle",
    marginLeft: "6px",
    padding: "2px",
    border: "none",
    borderRadius: "4px",
    background: "transparent",
    color: "hsl(var(--muted-foreground))",
    cursor: "pointer",
  },
  ".cm-diagnosticCopy:hover": {
    color: "hsl(var(--foreground))",
    backgroundColor: "hsl(var(--accent))",
  },
});
