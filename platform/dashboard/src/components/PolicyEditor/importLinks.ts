/**
 * `import:` lists in the policy editor, read the way the SDK reads them
 * (hexgate/security/compose/imports.py):
 *
 *   * Each entry is underlined; a Ctrl/⌘ click on it opens the file it
 *     names. An entry is `path` (the whole file) or `path#name` (one export
 *     of its `export:` block), the path relative to the open file.
 *   * An entry the SDK would refuse gets a wavy amber underline and says why:
 *     no such file, a path leaving the project, the entry file, a file that
 *     declares `agents:`, or an export the file doesn't have.
 *   * Typing in a list completes one level of the tree at a time (folders,
 *     then the files in them), and after `#`, the file's exports. It leaves
 *     out what the SDK refuses to import and what the list already holds.
 *
 * The open file, the project's files and how to open one arrive through
 * `setImportContext`, like the assistant's lines: the extension itself never
 * changes, so the editor is not reconfigured as files come and go.
 */
import {
  acceptCompletion,
  autocompletion,
  startCompletion,
  type Completion,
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

import { ENTRY_FILE } from "@/lib/file_tree";
import {
  resolveImportPath,
  splitImportRef,
  type ImportFacts,
} from "@/lib/imports";
import { MOD_KEY_LABEL } from "@/lib/hotkeys";

export interface ImportContext {
  /** The open file's project path: its imports resolve from its directory. */
  file: string;
  /** Every file an import may name (stored ones and unsaved new ones), with
   * what each offers an importer. */
  files: ReadonlyMap<string, ImportFacts>;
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

/** Whether Ctrl/⌘ is held: the editor then carries `cm-import-mod`, and an
 * entry that opens a file shows the pointing hand. Through the state rather
 * than the DOM, since CodeMirror rewrites the editor's classes itself. */
const setModHeld = StateEffect.define<boolean>();

const modHeld = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setModHeld)) return e.value;
    return value;
  },
  provide: (f) =>
    EditorView.editorAttributes.from(
      f,
      (on): Record<string, string> => (on ? { class: "cm-import-mod" } : {}),
    ),
});

function syncModHeld(view: EditorView, on: boolean) {
  if (view.state.field(modHeld) !== on) {
    view.dispatch({ effects: setModHeld.of(on) });
  }
}

/** One entry written in an `import:` list, its quotes left out. */
export interface ImportRef {
  from: number;
  to: number;
  ref: string;
}

type ScalarNode = { name: string; from: number; to: number };

function refOf(text: string, n: ScalarNode): ImportRef | null {
  if (n.name === "Literal") {
    return { from: n.from, to: n.to, ref: text.slice(n.from, n.to) };
  }
  if (n.name === "QuotedLiteral" && n.to - n.from >= 2) {
    return {
      from: n.from + 1,
      to: n.to - 1,
      ref: text.slice(n.from + 1, n.to - 1),
    };
  }
  return null;
}

/** The entries of every `import:` list in the document, at any depth. */
export function importRefs(text: string): ImportRef[] {
  const out: ImportRef[] = [];
  parser.parse(text).iterate({
    enter(node) {
      if (node.name !== "Pair") return;
      const key = node.node.getChild("Key");
      if (!key || text.slice(key.from, key.to).trim() !== "import") return;
      for (let v = key.nextSibling; v; v = v.nextSibling) {
        if (v.name === "FlowSequence" || v.name === "BlockSequence") {
          for (const item of v.getChildren("Item")) {
            const ref = item.firstChild && refOf(text, item.firstChild);
            if (ref) out.push(ref);
          }
        }
      }
    },
  });
  return out;
}

/** The other entries of the list `pos` is in, as written. */
export function listSiblings(text: string, pos: number): string[] {
  for (
    let n: ReturnType<ReturnType<typeof parser.parse>["resolveInner"]> | null =
      parser.parse(text).resolveInner(pos, -1);
    n;
    n = n.parent
  ) {
    if (n.name !== "FlowSequence" && n.name !== "BlockSequence") continue;
    const out: string[] = [];
    for (const item of n.getChildren("Item")) {
      const ref = item.firstChild && refOf(text, item.firstChild);
      if (ref && !(ref.from <= pos && pos <= ref.to)) out.push(ref.ref);
    }
    return out;
  }
  return [];
}

/** Where an entry of the open file leads: the file it names, when there is
 * one, and what the SDK would refuse about the entry, when anything. */
export function importTarget(
  ctx: Pick<ImportContext, "file" | "files">,
  ref: string,
): { path: string | null; problem: string | null } {
  const { path: written, name } = splitImportRef(ref);
  const path = resolveImportPath(ctx.file, written);
  if (path === null) {
    return { path: null, problem: "This path leaves the project" };
  }
  const facts = ctx.files.get(path);
  if (!facts) return { path: null, problem: `No file at ${path}` };
  if (path === ENTRY_FILE) {
    return { path, problem: "The entry file can't be imported" };
  }
  if (!facts.leaf) {
    return {
      path,
      problem: `${path} declares agents:, and only leaf files can be imported`,
    };
  }
  if (
    name !== null &&
    facts.exports !== null &&
    !facts.exports.includes(name)
  ) {
    return { path, problem: `${path} has no export named ${name}` };
  }
  return { path, problem: null };
}

function decorate(state: EditorState, refs: ImportRef[]): DecorationSet {
  const ctx = state.field(importContext);
  if (!ctx) return Decoration.none;
  return Decoration.set(
    refs.map(({ from, to, ref }) => {
      const { path, problem } = importTarget(ctx, ref);
      const open = path ? `${MOD_KEY_LABEL}click to open ${path}` : null;
      return Decoration.mark({
        class: [
          problem ? "cm-import-missing" : "cm-import-link",
          path ? "cm-import-open" : "",
        ].join(" "),
        attributes: {
          title: [problem, open].filter(Boolean).join(" · "),
        },
      }).range(from, to);
    }),
  );
}

const plugin = ViewPlugin.fromClass(
  class {
    refs: ImportRef[];
    decorations: DecorationSet;
    // Ctrl/⌘ pressed or released while the pointer rests on the editor; a
    // blur drops it, as the key may be released in another window.
    onKey: (e: KeyboardEvent) => void;
    onBlur: () => void;
    constructor(view: EditorView) {
      this.refs = importRefs(view.state.doc.toString());
      this.decorations = decorate(view.state, this.refs);
      this.onKey = (e) => syncModHeld(view, e.ctrlKey || e.metaKey);
      this.onBlur = () => syncModHeld(view, false);
      window.addEventListener("keydown", this.onKey);
      window.addEventListener("keyup", this.onKey);
      window.addEventListener("blur", this.onBlur);
    }
    destroy() {
      window.removeEventListener("keydown", this.onKey);
      window.removeEventListener("keyup", this.onKey);
      window.removeEventListener("blur", this.onBlur);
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
      // A key pressed outside the window shows up on the next move.
      mousemove(e, view) {
        syncModHeld(view, e.ctrlKey || e.metaKey);
      },
      mousedown(e, view) {
        if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
        const ctx = view.state.field(importContext);
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (!ctx || pos === null) return false;
        const hit = this.refs.find((r) => r.from <= pos && pos <= r.to);
        if (!hit) return false;
        // A file opens even when the entry is wrong: it is where to look.
        const { path } = importTarget(ctx, hit.ref);
        if (!path) return false;
        e.preventDefault();
        ctx.open(path);
        return true;
      },
    },
  },
);

const ENTRY_CHARS = String.raw`[\w./#-]*`;
const FLOW_ITEM = new RegExp(
  String.raw`\bimport\s*:\s*\[(?:[^\]]*,)?\s*["']?(` + ENTRY_CHARS + ")$",
);
const BLOCK_ITEM = new RegExp(
  String.raw`^(\s*)-\s+["']?(` + ENTRY_CHARS + ")$",
);
const IMPORT_KEY = /^\s*import\s*:\s*(#.*)?$/;

/** Where the entry being typed at `pos` starts, when `pos` is in an item of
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

/** Whether the open file may import `path` whole: the SDK refuses the open
 * file itself (a cycle), the entry file, and a file declaring `agents:`. */
function importable(ctx: ImportContext, path: string): boolean {
  return (
    path !== ctx.file &&
    path !== ENTRY_FILE &&
    (ctx.files.get(path)?.leaf ?? false)
  );
}

/** Picking a folder writes it and opens its level at once. */
function applyFolder(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
) {
  view.dispatch({
    changes: { from, to, insert: completion.label },
    selection: { anchor: from + completion.label.length },
  });
  startCompletion(view);
}

/** The level of the tree under `dir` written as `written` (the entry typed
 * so far, up to its last `/`): its folders holding something importable,
 * `../` when there is a level above, and the importable files not already
 * in the list. */
function levelOptions(
  ctx: ImportContext,
  dir: string,
  written: string,
  taken: ReadonlySet<string>,
): Completion[] {
  const prefix = dir ? `${dir}/` : "";
  const folders = new Set<string>();
  const files: Completion[] = [];
  for (const path of [...ctx.files.keys()].sort()) {
    if (!path.startsWith(prefix) || !importable(ctx, path)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      folders.add(rest.slice(0, slash));
    } else if (!taken.has(path)) {
      const exports = ctx.files.get(path)?.exports ?? [];
      files.push({
        label: written + rest,
        type: "file",
        detail: exports.length ? `#${exports.join(" #")}` : undefined,
      });
    }
  }
  // `../` only while climbing (nothing written yet, or more `../`): after a
  // folder it would only walk back out of it.
  const up =
    /^(\.\.\/)*$/.test(written) &&
    resolveImportPath(ctx.file, `${written}../_`) !== null
      ? [{ label: `${written}../`, type: "folder", apply: applyFolder }]
      : [];
  return [
    ...up,
    ...[...folders].map((f) => ({
      label: `${written}${f}/`,
      type: "folder",
      apply: applyFolder,
    })),
    ...files,
  ];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Completions while typing an entry of an `import:` list: one level of the
 * tree at a time, written relative to the open file, or after `#`, the
 * exports of the file before it. */
export function importCompletions(
  cc: CompletionContext,
): CompletionResult | null {
  const ctx = cc.state.field(importContext, false);
  if (!ctx) return null;
  const text = cc.state.doc.toString();
  const item = importItemAt(text, cc.pos);
  if (!item) return null;
  const siblings = listSiblings(text, cc.pos);

  const hash = item.typed.indexOf("#");
  if (hash >= 0) {
    const written = item.typed.slice(0, hash);
    const path = resolveImportPath(ctx.file, written);
    if (path === null || !importable(ctx, path)) return null;
    const used = new Set(
      siblings
        .map(splitImportRef)
        .filter((s) => resolveImportPath(ctx.file, s.path) === path)
        .map((s) => s.name),
    );
    const options = (ctx.files.get(path)?.exports ?? [])
      .filter((name) => !used.has(name))
      .map((name) => ({ label: name, type: "property" }));
    return { from: item.from + hash + 1, options, validFor: /^[\w-]*$/ };
  }

  const written = item.typed.slice(0, item.typed.lastIndexOf("/") + 1);
  // The folder `written` names: resolve a child of it and keep its parent.
  const probe = resolveImportPath(ctx.file, `${written}_`);
  if (probe === null) return null;
  const dir = probe.split("/").slice(0, -1).join("/");
  const taken = new Set(
    siblings
      .map(splitImportRef)
      .filter((s) => s.name === null)
      .map((s) => resolveImportPath(ctx.file, s.path))
      .filter((p): p is string => p !== null),
  );
  return {
    from: item.from,
    options: levelOptions(ctx, dir, written, taken),
    validFor: new RegExp(`^${escapeRegExp(written)}[\\w.-]*$`),
  };
}

/** The links and completions; inert until `setImportContext` gives them a
 * context. */
export const importLinks = [
  importContext,
  modHeld,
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
    "&.cm-import-mod .cm-import-open": { cursor: "pointer" },
    ".cm-import-missing": {
      textDecoration: "underline wavy var(--color-approval)",
      textUnderlineOffset: "3px",
    },
  }),
];
