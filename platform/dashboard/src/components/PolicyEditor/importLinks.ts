/**
 * Links on `import:` paths: each path in an `import:` list (flow or block)
 * is underlined, and a Ctrl/⌘ click on it opens the file it names. A path
 * naming no file of the project, or one the SDK would refuse, gets a wavy
 * amber underline instead, and no link. Typing in an `import:` list offers
 * the project's files, written relative to the open file.
 *
 * The open file, the project's file names and how to open one arrive
 * through `setImportContext`, like the assistant's lines: the extension
 * itself never changes, so the editor is not reconfigured as files come and
 * go.
 */
import {
  acceptCompletion,
  autocompletion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { parser } from "@lezer/yaml";
import {
  Prec,
  StateEffect,
  StateField,
  type EditorState,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

import { relativeImportPath, resolveImportPath } from "@/lib/imports";
import { MOD_KEY_LABEL } from "@/lib/hotkeys";

export interface ImportContext {
  /** The open file's project path: its imports resolve from its directory. */
  file: string;
  /** Every file an import may name (stored ones and unsaved new ones). */
  known: ReadonlySet<string>;
  /** Opens a file, given its project path. */
  open: (path: string) => void;
}

export const setImportContext = StateEffect.define<ImportContext | null>();

const importContext = StateField.define<ImportContext | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setImportContext)) return e.value;
    return value;
  },
});

/** One path written in an `import:` list, its quotes left out. */
export interface ImportRef {
  from: number;
  to: number;
  ref: string;
}

/** The paths of every `import:` list in the document, at any depth. */
export function importRefs(text: string): ImportRef[] {
  const out: ImportRef[] = [];
  const push = (n: { name: string; from: number; to: number }) => {
    if (n.name === "Literal") {
      out.push({ from: n.from, to: n.to, ref: text.slice(n.from, n.to) });
    } else if (n.name === "QuotedLiteral" && n.to - n.from >= 2) {
      out.push({
        from: n.from + 1,
        to: n.to - 1,
        ref: text.slice(n.from + 1, n.to - 1),
      });
    }
  };
  parser.parse(text).iterate({
    enter(node) {
      if (node.name !== "Pair") return;
      const key = node.node.getChild("Key");
      if (!key || text.slice(key.from, key.to).trim() !== "import") return;
      for (let v = key.nextSibling; v; v = v.nextSibling) {
        if (v.name === "FlowSequence" || v.name === "BlockSequence") {
          for (const item of v.getChildren("Item")) {
            if (item.firstChild) push(item.firstChild);
          }
        }
      }
    },
  });
  return out;
}

/** Where `ref`, written in the open file, leads: the file to open, or why
 * there is none. */
export function importTarget(
  ctx: Pick<ImportContext, "file" | "known">,
  ref: string,
): { path: string } | { missing: string } {
  const path = resolveImportPath(ctx.file, ref);
  if (path === null) return { missing: "This path leaves the project" };
  if (!ctx.known.has(path)) return { missing: `No file at ${path}` };
  return { path };
}

function decorate(state: EditorState, refs: ImportRef[]): DecorationSet {
  const ctx = state.field(importContext);
  if (!ctx) return Decoration.none;
  return Decoration.set(
    refs.map(({ from, to, ref }) => {
      const target = importTarget(ctx, ref);
      return "path" in target
        ? Decoration.mark({
            class: "cm-import-link",
            attributes: {
              title: `${MOD_KEY_LABEL}click to open ${target.path}`,
            },
          }).range(from, to)
        : Decoration.mark({
            class: "cm-import-missing",
            attributes: { title: target.missing },
          }).range(from, to);
    }),
  );
}

const plugin = ViewPlugin.fromClass(
  class {
    refs: ImportRef[];
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.refs = importRefs(view.state.doc.toString());
      this.decorations = decorate(view.state, this.refs);
    }
    update(u: ViewUpdate) {
      const ctxChanged =
        u.startState.field(importContext) !== u.state.field(importContext);
      if (u.docChanged) this.refs = importRefs(u.state.doc.toString());
      if (u.docChanged || ctxChanged) {
        this.decorations = decorate(u.state, this.refs);
      }
    }
  },
  {
    decorations: (p) => p.decorations,
    eventHandlers: {
      mousedown(e, view) {
        if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
        const ctx = view.state.field(importContext);
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (!ctx || pos === null) return false;
        const hit = this.refs.find((r) => r.from <= pos && pos <= r.to);
        if (!hit) return false;
        const target = importTarget(ctx, hit.ref);
        if (!("path" in target)) return false;
        e.preventDefault();
        ctx.open(target.path);
        return true;
      },
    },
  },
);
const PATH_CHARS = String.raw`[\w./-]*`;
const FLOW_ITEM = new RegExp(
  String.raw`\bimport\s*:\s*\[(?:[^\]]*,)?\s*["']?(` + PATH_CHARS + ")$",
);
const BLOCK_ITEM = new RegExp(String.raw`^(\s*)-\s+["']?(` + PATH_CHARS + ")$");
const IMPORT_KEY = /^\s*import\s*:\s*(#.*)?$/;

/** Where the path being typed at `pos` starts, when `pos` is in an item of
 * an `import:` list: after `import: [` or a comma in a flow list, or after
 * the dash of a block item under `import:`. Null anywhere else. */
export function importItemAt(
  text: string,
  pos: number,
): { from: number; typed: string } | null {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const before = text.slice(lineStart, pos);
  const flow = FLOW_ITEM.exec(before);
  if (flow) return { from: pos - flow[1].length, typed: flow[1] };
  const block = BLOCK_ITEM.exec(before);
  if (!block) return null;
  // The item's parent is the first line above that is neither blank nor
  // another item at the same indent; it must be `import:`, no deeper.
  const indent = block[1].length;
  for (const line of text.slice(0, lineStart).split("\n").reverse()) {
    if (line.trim() === "") continue;
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent === indent && line.trimStart().startsWith("-")) continue;
    return lineIndent <= indent && IMPORT_KEY.test(line)
      ? { from: pos - block[2].length, typed: block[2] }
      : null;
  }
  return null;
}

/** The project's files, offered while typing in an `import:` list, each
 * written relative to the open file. */
export function importCompletions(
  cc: CompletionContext,
): CompletionResult | null {
  const ctx = cc.state.field(importContext, false);
  if (!ctx) return null;
  const item = importItemAt(cc.state.doc.toString(), cc.pos);
  if (!item) return null;
  const options = [...ctx.known]
    .filter((name) => name !== ctx.file)
    .sort()
    .map((name) => ({
      label: relativeImportPath(ctx.file, name),
      type: "file",
    }));
  return { from: item.from, options, validFor: /^[\w./-]*$/ };
}

/** The links and completions; inert until `setImportContext` gives them a
 * context. */
export const importLinks = [
  importContext,
  plugin,
  autocompletion({ override: [importCompletions] }),
  // Tab takes the highlighted completion while the list is open; with no list
  // `acceptCompletion` declines and Tab indents as before.
  Prec.highest(keymap.of([{ key: "Tab", run: acceptCompletion }])),
  // The editor's base theme is a dark one, which would paint the list dark on
  // the light dashboard: draw it from the dashboard's own tokens, which follow
  // the mode.
  EditorView.theme({
    ".cm-tooltip.cm-tooltip-autocomplete": {
      backgroundColor: "hsl(var(--popover))",
      color: "hsl(var(--popover-foreground))",
      border: "1px solid hsl(var(--border))",
      borderRadius: "8px",
      boxShadow: "0 8px 24px rgb(0 0 0 / 0.12)",
      overflow: "hidden",
    },
    ".cm-tooltip-autocomplete > ul": {
      fontFamily: "var(--font-mono)",
      padding: "4px",
    },
    ".cm-tooltip-autocomplete > ul > li": {
      padding: "3px 8px",
      borderRadius: "5px",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "hsl(var(--accent))",
      color: "hsl(var(--accent-foreground))",
    },
    ".cm-completionMatchedText": {
      textDecoration: "none",
      fontWeight: "600",
      color: "hsl(var(--primary))",
    },
  }),
  EditorView.baseTheme({
    ".cm-import-link": {
      textDecoration: "underline dotted",
      textUnderlineOffset: "3px",
    },
    ".cm-import-link:hover": { textDecorationStyle: "solid" },
    ".cm-import-missing": {
      textDecoration: "underline wavy var(--color-approval)",
      textUnderlineOffset: "3px",
    },
  }),
];
