/**
 * `import:` lists in the policy editor, read the way the SDK reads them
 * (hexgate/security/compose/imports.py):
 *
 *   * Each entry is underlined; a Ctrl/⌘ click on it opens the file it
 *     names. An entry is `path` (the whole file) or `path#name` (one export
 *     of its `export:` block), the path relative to the open file.
 *   * An entry the SDK would refuse gets a wavy red underline, an error since
 *     the save would fail, and says why: no such file, a path leaving the
 *     project, the entry file, a file that declares `agents:`, `guards:` or
 *     `usage:`, an export the file doesn't have, a `boundary:` in what it
 *     brings, or a cycle back to the open file.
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
  closeCompletion,
  moveCompletionSelection,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { Tree } from "@lezer/common";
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
import type { Diagnostic } from "@codemirror/lint";
import { messageWithCopy } from "./diagnostics";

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
  /** The export whose list it is in (`export: {name: {import: […]}}`); null
   * for any other list. The SDK walks an export's imports from that export,
   * so a cycle is counted from it. */
  scope: string | null;
}

type ScalarNode = { name: string; from: number; to: number };
type SyntaxNode = ReturnType<Tree["resolveInner"]>;

/** The text of an entry, its quotes left out; null for an empty one, which
 * names nothing and leaves nothing to mark. */
function refOf(text: string, n: ScalarNode): Omit<ImportRef, "scope"> | null {
  let { from, to } = n;
  if (n.name === "QuotedLiteral") {
    // A quote still open while typing (`- "ca`) has no closing one to drop,
    // and runs on past its line: the entry is what the line holds.
    if (to - from >= 2 && text[to - 1] === text[from]) {
      to--;
    } else {
      const eol = text.indexOf("\n", from);
      if (eol >= 0 && eol < to) to = eol;
    }
    from++;
  } else if (n.name !== "Literal") {
    return null;
  }
  return from < to ? { from, to, ref: text.slice(from, to) } : null;
}

function keyOf(text: string, pair: SyntaxNode): string | null {
  const key = pair.getChild("Key");
  return key ? text.slice(key.from, key.to).trim() : null;
}

/** The export a list under `pair` (an `import:` pair) belongs to: the pair is
 * in the body of `name` under the top-level `export:`. */
function exportScope(text: string, pair: SyntaxNode): string | null {
  const keys: string[] = [];
  for (let n = pair.parent; n; n = n.parent) {
    if (n.name === "Pair") keys.unshift(keyOf(text, n) ?? "");
  }
  return keys.length === 2 && keys[0] === "export" ? keys[1] : null;
}

/** The document's syntax tree: the editor's own when it has the YAML
 * language and has parsed this far, else a parse of `text`. */
function treeOf(state: EditorState): Tree {
  return (
    ensureSyntaxTree(state, state.doc.length, 50) ??
    parser.parse(state.doc.toString())
  );
}

/** The entries of every `import:` list in the document, at any depth. */
export function importRefs(
  text: string,
  tree: Tree = parser.parse(text),
): ImportRef[] {
  const out: ImportRef[] = [];
  tree.iterate({
    enter(node) {
      if (node.name !== "Pair" || keyOf(text, node.node) !== "import") return;
      const scope = exportScope(text, node.node);
      // The key is there: it just read `import`.
      for (
        let v = node.node.getChild("Key")!.nextSibling;
        v;
        v = v.nextSibling
      ) {
        if (v.name === "FlowSequence" || v.name === "BlockSequence") {
          for (const item of v.getChildren("Item")) {
            const ref = item.firstChild && refOf(text, item.firstChild);
            if (ref) out.push({ ...ref, scope });
          }
        }
      }
    },
  });
  return out;
}

/** The other entries of the list `pos` is in, as written, and the export
 * the list belongs to. */
export function listAt(
  text: string,
  pos: number,
  tree: Tree = parser.parse(text),
): { siblings: string[]; scope: string | null } {
  for (let n: SyntaxNode | null = tree.resolveInner(pos, -1); n; n = n.parent) {
    if (n.name !== "FlowSequence" && n.name !== "BlockSequence") continue;
    const siblings: string[] = [];
    for (const item of n.getChildren("Item")) {
      const ref = item.firstChild && refOf(text, item.firstChild);
      if (ref && !(ref.from <= pos && pos <= ref.to)) siblings.push(ref.ref);
    }
    const pair = n.parent?.name === "Pair" ? n.parent : null;
    return { siblings, scope: pair ? exportScope(text, pair) : null };
  }
  return { siblings: [], scope: null };
}

type FilesContext = Pick<ImportContext, "file" | "files">;

/** Whether importing `path` (`name` its export, or null for the whole file)
 * from the list of `scope` in the open file leads back there, which the SDK
 * refuses as a cycle: the open file is the entry, reached by any path (the
 * SDK refuses any import of it), or this same file and scope. The imports
 * read are those of each scope reached, from its own file's directory. */
function leadsBack(
  ctx: FilesContext,
  path: string,
  name: string | null,
  scope: string | null,
): boolean {
  const start = `${ctx.file}#${scope ?? ""}`;
  const back = (p: string, n: string | null) =>
    ctx.file === ENTRY_FILE ? p === ENTRY_FILE : `${p}#${n ?? ""}` === start;
  const seen = new Set<string>();
  const walk = (p: string, n: string | null): boolean => {
    if (back(p, n)) return true;
    const key = `${p}#${n ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const facts = ctx.files.get(p);
    const imports =
      n === null ? facts?.imports : facts?.exportScopes[n]?.imports;
    return (imports ?? []).some((ref) => {
      const sub = splitImportRef(ref);
      const subPath = resolveImportPath(p, sub.path);
      return subPath !== null && walk(subPath, sub.name);
    });
  };
  return walk(path, name);
}

/** What the SDK would refuse about importing `path`, a file of the project
 * (`facts` what it offers), `name` its export or null for the whole file,
 * from the list of `scope` in the open file; null when nothing. */
function refusal(
  ctx: FilesContext,
  path: string,
  facts: ImportFacts,
  name: string | null,
  scope: string | null,
): string | null {
  if (path === ENTRY_FILE) return "The entry file can't be imported";
  if (!facts.leaf) {
    return `${path} declares agents:, and only leaf files can be imported`;
  }
  if (facts.agentLevel) {
    return `${path} declares ${facts.agentLevel}:, which can't be imported: it belongs in the entry file`;
  }
  if (name !== null && facts.exports !== null) {
    if (!facts.exports.includes(name)) {
      return `${path} has no export named ${name}`;
    }
  }
  const brought = name === null ? facts : facts.exportScopes[name];
  if (brought?.boundary) {
    return `${name === null ? path : `${path}#${name}`} declares boundary:, and an import may only grant: the boundary belongs in this file`;
  }
  if (leadsBack(ctx, path, name, scope)) {
    return `This import leads back to ${ctx.file}: a cycle`;
  }
  return null;
}

/** Where an entry of the open file leads: the file it names, when there is
 * one, and what the SDK would refuse about the entry, when anything. `scope`
 * is the export whose list holds the entry (null for any other list). */
export function importTarget(
  ctx: FilesContext,
  ref: string,
  scope: string | null = null,
): { path: string | null; problem: string | null } {
  const { path: written, name } = splitImportRef(ref);
  const path = resolveImportPath(ctx.file, written);
  if (path === null) {
    return { path: null, problem: "This path leaves the project" };
  }
  const facts = ctx.files.get(path);
  if (!facts) return { path: null, problem: `No file at ${path}` };
  return { path, problem: refusal(ctx, path, facts, name, scope) };
}

function decorate(state: EditorState, refs: ImportRef[]): DecorationSet {
  const ctx = state.field(importContext);
  if (!ctx) return Decoration.none;
  return Decoration.set(
    refs.map(({ from, to, ref, scope }) => {
      const { path, problem } = importTarget(ctx, ref, scope);
      const open = path ? `${MOD_KEY_LABEL}click to open ${path}` : null;
      // A refused entry's reason is a lint (`importDiagnostics`): its
      // underline, gutter dot and tooltip; here only how to open it.
      return Decoration.mark({
        class: [
          problem ? "cm-import-error" : "cm-import-link",
          path ? "cm-import-open" : "",
        ].join(" "),
        attributes: open ? { title: open } : {},
      }).range(from, to);
    }),
  );
}

/** The entries the SDK would refuse, as lint diagnostics: an error each,
 * with the reason and a copy button, so they get the red underline, the
 * gutter dot and the tooltip the server's lints get. Pushed along with
 * them (PolicyEditor), as the lint state holds one list. */
export function importDiagnostics(state: EditorState): Diagnostic[] {
  const ctx = state.field(importContext, false);
  if (!ctx) return [];
  return importRefs(state.doc.toString(), treeOf(state)).flatMap(
    ({ from, to, ref, scope }) => {
      const { problem } = importTarget(ctx, ref, scope);
      if (!problem) return [];
      return [
        {
          from,
          to,
          severity: "error",
          message: problem,
          renderMessage: () => messageWithCopy(problem),
        } satisfies Diagnostic,
      ];
    },
  );
}

const plugin = ViewPlugin.fromClass(
  class {
    // The tree the entries were read from: the editor parses as it goes, so
    // the entries are read again only when it hands over a new tree.
    tree: Tree;
    refs: ImportRef[];
    decorations: DecorationSet;
    // Ctrl/⌘ pressed or released while the pointer rests on the editor; a
    // blur drops it, as the key may be released in another window.
    onKey: (e: KeyboardEvent) => void;
    onBlur: () => void;
    constructor(view: EditorView) {
      this.tree = treeOf(view.state);
      this.refs = importRefs(view.state.doc.toString(), this.tree);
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
      // A parse finished in the background brings a tree with no doc change.
      const parsed = syntaxTree(u.startState) !== syntaxTree(u.state);
      const tree = u.docChanged || parsed ? treeOf(u.state) : this.tree;
      const treeChanged = tree !== this.tree;
      if (treeChanged) {
        this.tree = tree;
        this.refs = importRefs(u.state.doc.toString(), tree);
      }
      if (treeChanged || ctxChanged) {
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
        const { path } = importTarget(ctx, hit.ref, hit.scope);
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

/** What the list of `scope` may take from `path`: the whole file, and the
 * exports the SDK would import from there. Nothing from the open file itself,
 * nor from a file the SDK refuses whatever is taken (the entry, one declaring
 * `agents:`, `guards:` or `usage:`). */
function offers(
  ctx: ImportContext,
  path: string,
  scope: string | null,
): { whole: boolean; exports: string[] } {
  const facts = ctx.files.get(path);
  const none = { whole: false, exports: [] };
  if (!facts || path === ctx.file) return none;
  if (path === ENTRY_FILE || !facts.leaf || facts.agentLevel) return none;
  return {
    whole: refusal(ctx, path, facts, null, scope) === null,
    exports: (facts.exports ?? []).filter(
      (name) => refusal(ctx, path, facts, name, scope) === null,
    ),
  };
}

/** Writes `insert` and opens the next level at once. */
function writeAndContinue(
  view: EditorView,
  insert: string,
  from: number,
  to: number,
) {
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
  });
  startCompletion(view);
}

/** Picking a folder writes it and opens its level. */
function applyFolder(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
) {
  writeAndContinue(view, completion.label, from, to);
}

/** Picking a file that can only be imported by export writes it up to its
 * `#` and offers the exports. */
function applyExportsOnly(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
) {
  writeAndContinue(view, `${completion.label}#`, from, to);
}

/** The level of the tree under `dir` written as `written` (the entry typed
 * so far, up to its last `/`): its folders holding something importable,
 * `../` when there is a level above, and the importable files not already
 * in the list, from the list of `scope`. */
function levelOptions(
  ctx: ImportContext,
  dir: string,
  written: string,
  taken: ReadonlySet<string>,
  scope: string | null,
): Completion[] {
  const prefix = dir ? `${dir}/` : "";
  const folders = new Set<string>();
  const files: Completion[] = [];
  for (const path of [...ctx.files.keys()].sort()) {
    if (!path.startsWith(prefix)) continue;
    const { whole, exports } = offers(ctx, path, scope);
    if (!whole && exports.length === 0) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      folders.add(rest.slice(0, slash));
    } else if (whole && !taken.has(path)) {
      files.push({
        label: written + rest,
        type: "file",
        detail: exports.length ? `#${exports.join(" #")}` : undefined,
      });
    } else if (!whole) {
      files.push({
        label: written + rest,
        type: "file",
        detail: `#${exports.join(" #")}`,
        apply: applyExportsOnly,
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
  const { siblings, scope } = listAt(text, cc.pos, treeOf(cc.state));

  const hash = item.typed.indexOf("#");
  if (hash >= 0) {
    const written = item.typed.slice(0, hash);
    const path = resolveImportPath(ctx.file, written);
    if (path === null) return null;
    const offered = offers(ctx, path, scope);
    if (!offered.whole && offered.exports.length === 0) return null;
    const used = new Set(
      siblings
        .map(splitImportRef)
        .filter((s) => resolveImportPath(ctx.file, s.path) === path)
        .map((s) => s.name),
    );
    const options = offered.exports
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
    options: levelOptions(ctx, dir, written, taken, scope),
    validFor: new RegExp(`^${escapeRegExp(written)}[\\w.-]*$`),
  };
}

/** Opens the list on request, only in an entry of an `import:` list: the key
 * stays free everywhere else. */
function startImportCompletion(view: EditorView): boolean {
  const { state } = view;
  if (!importItemAt(state.doc.toString(), state.selection.main.head)) {
    return false;
  }
  return startCompletion(view);
}

/** The list's keys. Each declines while no list is open, so the key keeps
 * its usual effect: Tab indents, the arrows move the cursor. */
const COMPLETION_KEYS = [
  { key: "Tab", run: acceptCompletion },
  { key: "Escape", run: closeCompletion },
  { key: "ArrowDown", run: moveCompletionSelection(true) },
  { key: "ArrowUp", run: moveCompletionSelection(false) },
  { key: "PageDown", run: moveCompletionSelection(true, "page") },
  { key: "PageUp", run: moveCompletionSelection(false, "page") },
  { key: "Ctrl-Space", run: startImportCompletion },
  { mac: "Alt-`", run: startImportCompletion },
  { mac: "Alt-i", run: startImportCompletion },
];

/** The links and completions; inert until `setImportContext` gives them a
 * context. */
export const importLinks = [
  importContext,
  modHeld,
  plugin,
  // Not its default keys: Ctrl-Space would be taken anywhere in the YAML, and
  // Enter would take the highlighted entry instead of breaking the line.
  autocompletion({ override: [importCompletions], defaultKeymap: false }),
  Prec.highest(keymap.of(COMPLETION_KEYS)),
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
    // A refused entry is underlined by its lint (importDiagnostics).
  }),
];
