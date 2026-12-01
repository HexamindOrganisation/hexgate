/**
 * Policy editor theme — a light and a dark variant, selected by the app theme
 * (see `codeTheme` / `lib/theme`). The syntax colours come from the policy
 * palette (`syntax/palette`) and are applied by the `cm-pol-*` marks that
 * `decorations` adds, so the same colours show in the editor, the assistant's
 * change diff and the Test panel.
 *
 * The surface (`background`) is `hsl(var(--editor))`, which is mode-aware, so
 * the editor ground tracks the `bg-editor` panes around it. Caret/selection use
 * `hsl(var(--primary))`, so the chosen accent flows through automatically.
 */
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import {
  DARK_INK,
  DARK_PALETTE,
  LIGHT_INK,
  LIGHT_PALETTE,
  type Palette,
  styleProps,
} from "./syntax/palette";
import { TOKEN_CLASSES, tokenClassName } from "./syntax/tokens";

// Chrome overrides per mode. Caret/selection use the accent var so they follow
// the accent scheme; the background is the mode-aware editor surface.
const darkChrome = {
  foreground: DARK_INK,
  gutterForeground: "#4a5261",
  caret: "hsl(var(--primary))",
  selection: "hsl(var(--primary) / 0.24)",
  selectionMatch: "hsl(var(--primary) / 0.16)",
  lineHighlight: "rgba(255,255,255,0.035)",
} as const;

const lightChrome = {
  foreground: LIGHT_INK,
  gutterForeground: "#b4b4c4",
  caret: "hsl(var(--primary))",
  selection: "hsl(var(--primary) / 0.16)",
  selectionMatch: "hsl(var(--primary) / 0.12)",
  lineHighlight: "rgba(0,0,0,0.03)",
} as const;

/** Editor chrome for one mode: surface, gutter, caret and selection. It is a
 * plain theme, so no lezer tag style is added; every coloured token comes from
 * the policy marks. */
function base(
  background: string,
  chrome: typeof darkChrome | typeof lightChrome,
  dark: boolean,
) {
  return EditorView.theme(
    {
      "&": {
        color: chrome.foreground,
        backgroundColor: background,
        fontSize: "14px",
        fontFamily: "var(--font-mono)",
      },
      ".cm-gutters": {
        backgroundColor: background,
        color: chrome.gutterForeground,
        border: "none",
      },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: chrome.caret },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        { backgroundColor: chrome.selection },
      ".cm-selectionMatch": { backgroundColor: chrome.selectionMatch },
      ".cm-activeLine, .cm-activeLineGutter": {
        backgroundColor: chrome.lineHighlight,
      },
    },
    { dark },
  );
}

/** Content padding, and one mark style per policy token class for this mode. */
function chromeAndSyntax(palette: Palette) {
  const marks = Object.fromEntries(
    TOKEN_CLASSES.map((cls) => [
      `.${tokenClassName(cls)}`,
      styleProps(palette[cls]),
    ]),
  );
  return [
    EditorView.theme({
      ".cm-content": { padding: "12px 16px" },
      ".cm-scroller": { fontFamily: "var(--font-mono)" },
      ...marks,
    }),
    // An explicit style with no rules turns off CodeMirror's default YAML
    // colours, which would otherwise paint over the policy marks.
    syntaxHighlighting(HighlightStyle.define([])),
  ];
}

const darkTheme = [
  base("hsl(var(--editor))", darkChrome, true),
  chromeAndSyntax(DARK_PALETTE),
];
const lightTheme = [
  base("hsl(var(--editor))", lightChrome, false),
  chromeAndSyntax(LIGHT_PALETTE),
];
const transparentDarkTheme = [
  base("transparent", darkChrome, true),
  chromeAndSyntax(DARK_PALETTE),
];
const transparentLightTheme = [
  base("transparent", lightChrome, false),
  chromeAndSyntax(LIGHT_PALETTE),
];

/** The editor theme for the current app mode. */
export function codeTheme(dark: boolean) {
  return dark ? darkTheme : lightTheme;
}

/** Transparent-surface variant (for a CodeMirror embedded in a translucent pane,
 * e.g. the Test panel's JSON box) — inherits the pane's shade but keeps the
 * mode-appropriate syntax palette. */
export function codeThemeTransparent(dark: boolean) {
  return dark ? transparentDarkTheme : transparentLightTheme;
}
