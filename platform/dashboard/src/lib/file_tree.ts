/**
 * Pure helpers backing the compose file tree — the left pane renders the
 * `policy_file` rows (a flat `{name, content}` list) as a nested tree by
 * splitting each name on `/`. The entry file `policy.yaml` is pinned at the
 * top; there is no tier axis and no folder entity (folders are derived from
 * names, exactly like a filesystem).
 */

import type { PolicyFileRead, PolicyLint } from "./api";
import { safely } from "./safely";

/** The compose entry file — the one the resolver starts from. */
export const ENTRY_FILE = "policy.yaml";

/** Whether a project composes (has a policy.yaml), so it has a resolved
 * policy and a matrix to show. */
export const isModular = (files: { name: string }[] | undefined) =>
  !!files?.some((f) => f.name === ENTRY_FILE);

/** A file's stable identity is just its full name — keys the per-file draft
 * map, the open-tab list, and the dirty set. */
export const fileKey = (name: string): string => name;

/** Last path segment — the display name (tab label, leaf label). */
export const baseName = (name: string): string => name.split("/").pop() ?? name;

export interface FileLeaf {
  type: "file";
  /** Last path segment — the display name. */
  name: string;
  /** Full file name (may contain slashes). */
  full: string;
}

export interface FolderNode {
  type: "folder";
  name: string;
  /** Path prefix this folder represents. */
  prefix: string;
  children: TreeNode[];
}

export type TreeNode = FolderNode | FileLeaf;

/** Walk/create the folder chain for `prefix`, returning the deepest folder's
 * child list. `""` (or a bare name) resolves to the passed-in root list. */
function folderChildren(roots: TreeNode[], prefix: string): TreeNode[] {
  const segments = prefix.split("/").filter(Boolean);
  let level = roots;
  let acc = "";
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    let folder = level.find(
      (n): n is FolderNode => n.type === "folder" && n.name === seg,
    );
    if (!folder) {
      folder = { type: "folder", name: seg, prefix: acc, children: [] };
      level.push(folder);
    }
    level = folder.children;
  }
  return level;
}

/** Insert one file into the child list, creating folders as needed. */
function insert(children: TreeNode[], full: string): void {
  const slash = full.lastIndexOf("/");
  const parent = slash === -1 ? "" : full.slice(0, slash);
  const name = slash === -1 ? full : full.slice(slash + 1);
  folderChildren(children, parent).push({ type: "file", name, full });
}

/** Whether a folder subtree contains any file (vs. only empty subfolders). An
 * empty folder — one with no file descendants — is the only one safe to drop. */
export function folderHasFiles(node: FolderNode): boolean {
  return node.children.some((c) => c.type === "file" || folderHasFiles(c));
}

/** Folders before files, each group alphabetically, recursively — but the
 * entry file `policy.yaml` sorts first of all at the root so it reads as the
 * project's starting point. */
function sortTree(nodes: TreeNode[], root: boolean): void {
  nodes.sort((a, b) => {
    if (root) {
      const aEntry = a.type === "file" && a.full === ENTRY_FILE;
      const bEntry = b.type === "file" && b.full === ENTRY_FILE;
      if (aEntry !== bEntry) return aEntry ? -1 : 1;
    }
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const n of nodes) if (n.type === "folder") sortTree(n.children, false);
}

/** Build the nested tree from the flat file list. `emptyFolders` are prefixes
 * with no file yet (see lib/empty_folders) — injected so a just-created folder
 * still renders; a prefix that a file already lives under is a no-op. */
export function buildFileTree(
  files: PolicyFileRead[],
  emptyFolders: string[] = [],
): TreeNode[] {
  const roots: TreeNode[] = [];
  for (const f of files) insert(roots, f.name);
  for (const prefix of emptyFolders) folderChildren(roots, prefix);
  sortTree(roots, true);
  return roots;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isContent(line: string): boolean {
  const t = line.trim();
  return t !== "" && !t.startsWith("#");
}

function escapeKey(key: string): string {
  return key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The row after the block `row` opens: the next content line no deeper. */
function blockEnd(lines: string[], row: number): number {
  const indent = indentOf(lines[row]);
  for (let r = row + 1; r < lines.length; r++) {
    if (isContent(lines[r]) && indentOf(lines[r]) <= indent) return r;
  }
  return lines.length;
}

/** The row of the block-mapping key at `path` (from the top), or null. */
function keyRow(lines: string[], path: string[]): number | null {
  let start = 0;
  let end = lines.length;
  let row: number | null = null;
  for (const key of path) {
    // The children of a block sit at the indent of its first content line.
    const first = lines.slice(start, end).findIndex(isContent);
    if (first < 0) return null;
    const indent = indentOf(lines[start + first]);
    const re = new RegExp(`^\\s*${escapeKey(key)}\\s*:(\\s|$)`);
    row = null;
    for (let r = start; r < end; r++) {
      if (indentOf(lines[r]) === indent && re.test(lines[r])) {
        row = r;
        break;
      }
    }
    if (row === null) return null;
    start = row + 1;
    end = blockEnd(lines, row);
  }
  return row;
}

/**
 * The row a composition error (`link-error`) is about, read from its
 * message, or null:
 *
 *   * a schema error names the key that failed, as pydantic writes it, on a
 *     line of its own (`agents.support_bot.roles.import`): its row, or its
 *     deepest parent there is (a list index or a key the YAML lacks stops
 *     the walk);
 *   * "cannot import 'X'" names the entry: the first row that writes it.
 */
function linkErrorRow(lines: string[], message: string): number | null {
  // The location is the whole unindented line under the header: a key may
  // hold a space (`{ mode allow }` reads as the key `mode allow`).
  const loc = /validation errors? for \w+\n(\S[^\n]*?)\s*\n/.exec(message);
  if (loc) {
    const path: string[] = [];
    for (const key of loc[1].split(".")) {
      if (/^\d+$/.test(key)) break;
      path.push(key);
    }
    for (let n = path.length; n > 0; n--) {
      const row = keyRow(lines, path.slice(0, n));
      if (row !== null) return row;
    }
    return null;
  }
  const ref = /cannot import '([^']+)'/.exec(message);
  if (ref) {
    const re = new RegExp(
      `(^|[\\s\\[,'"-])${escapeKey(ref[1])}($|[\\s\\],'"])`,
    );
    return findRow(lines, 0, lines.length, re);
  }
  return null;
}

/** The first row in [start, end) matching `re`, or null. */
function findRow(
  lines: string[],
  start: number,
  end: number,
  re: RegExp,
): number | null {
  for (let r = start; r < end; r++) if (re.test(lines[r])) return r;
  return null;
}

/**
 * 1-based line of a lint within the open file, or null. The server's own
 * line when it gives one; otherwise the lint is placed by what it names:
 *
 *   * A lint naming an agent points into that agent's block under the
 *     top-level `agents:`, and into its role's block under `roles:` when it
 *     names one: at the tool's key there, else at that block's `import:`
 *     line (the tool came through an import), else at the block's own key.
 *     `unknown-agent` is about the agent itself, so it points at its key.
 *   * Otherwise a tool-scoped lint points at the first line declaring that
 *     tool (a `  <tool>:` entry under `tools:`).
 *
 * Whole-file lints stay unanchored and surface in the banner and the
 * inspector's list instead.
 *
 * The placement is inferred, so it is guarded: if it throws on a shape it
 * doesn't expect, the lint stays unanchored (it still shows in the banner)
 * rather than the exception unmounting the app, which has no error boundary.
 */
export function lintToLine(content: string, lint: PolicyLint): number | null {
  return safely(
    "Placing a lint on its line",
    () => placeLint(content, lint),
    null,
  );
}

function placeLint(content: string, lint: PolicyLint): number | null {
  if (lint.line) return lint.line;
  const lines = content.split("\n");
  if (lint.code === "link-error") {
    const row = linkErrorRow(lines, lint.message);
    if (row !== null) return row + 1;
  }
  const toolRe = lint.tool
    ? new RegExp(`^\\s+${escapeKey(lint.tool)}\\s*:(\\s|$)`)
    : null;
  // Inside an agent's or role's block the tool may sit in a one-line map
  // (`tools: { refund: {} }`) too: a key after `{` or `,` counts there.
  const toolInBlockRe = lint.tool
    ? new RegExp(`(^\\s+|[{,]\\s*)${escapeKey(lint.tool)}\\s*:(\\s|$)`)
    : null;

  const agentRow = lint.agent ? keyRow(lines, ["agents", lint.agent]) : null;
  if (lint.agent && agentRow !== null) {
    if (lint.code === "unknown-agent") return agentRow + 1;
    const roleRow = lint.role
      ? keyRow(lines, ["agents", lint.agent, "roles", lint.role])
      : null;
    const scope = roleRow ?? agentRow;
    const end = blockEnd(lines, scope);
    const at =
      (toolInBlockRe && findRow(lines, scope + 1, end, toolInBlockRe)) ??
      findRow(lines, scope + 1, end, /^\s*import\s*:/) ??
      scope;
    return at + 1;
  }

  if (!toolRe) return null;
  // Tool entries are always nested under `tools:`, so they're indented: a
  // same-named top-level key doesn't count.
  const row = findRow(lines, 0, lines.length, toolRe);
  return row === null ? null : row + 1;
}
