/**
 * Rewrite compose `import:` references when a file is renamed or moved.
 *
 * A compose file names the files it pulls in by path, inside an `import:` list
 * (`import: [caps/refunds.yaml]`). Renaming `caps/refunds.yaml` therefore has to
 * update every file that imported the old path, or the policy stops composing.
 *
 * Detection parses the YAML and looks only at `import:` lists, so a file that
 * merely *mentions* a path (in a comment, a description) isn't mistaken for an
 * importer. The rewrite itself is a surgical token replace rather than a
 * parse + re-emit: re-emitting would reflow the document and drop the author's
 * comments/formatting. A path is a distinctive token, and the replace is
 * boundary-guarded so it can't match a path that's a prefix/suffix of a longer
 * one (`a.yaml` inside `sub/a.yaml`).
 */

import { load } from "js-yaml";

// Characters that make up a file path; used as the token boundary.
const PATH_BOUNDARY = "[\\w./-]";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Match `path` as a whole token: preceded by start-or-non-path-char (captured
// so it can be preserved) and not followed by a path char. Lookahead only — no
// lookbehind, which some older engines reject at construction time.
function tokenPattern(path: string, flags: string): RegExp {
  return new RegExp(
    `(^|[^${PATH_BOUNDARY.slice(1, -1)}])(${escapeRegExp(path)})(?!${PATH_BOUNDARY})`,
    flags,
  );
}

/** Every path listed in an `import:` anywhere in the parsed document. */
function collectImports(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const child of node) collectImports(child, into);
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "import" && Array.isArray(v)) {
        for (const p of v) if (typeof p === "string") into.add(p);
      }
      collectImports(v, into);
    }
  }
}

/**
 * Each file another one imports, with the files that import it, sorted: every
 * `import:` anywhere in a file (an agent's roles included), resolved as the
 * SDK does (`resolveImportPath`, an `#export` dropped). A file that doesn't
 * parse imports nothing here; the server, which refuses to delete a file
 * still imported, stays the last word.
 */
export function importersOf(
  files: readonly { name: string; content: string }[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of files) {
    const refs = new Set<string>();
    try {
      collectImports(load(f.content), refs);
    } catch {
      continue;
    }
    for (const ref of refs) {
      const path = resolveImportPath(f.name, splitImportRef(ref).path);
      if (path === null || path === f.name) continue;
      const by = out.get(path) ?? [];
      if (!by.includes(f.name)) by.push(f.name);
      out.set(path, by);
    }
  }
  for (const by of out.values()) by.sort();
  return out;
}

/** The named agents declared in a compose entry file — the keys of its top-level
 * `agents:` map, sorted. Agents can only be declared in the entry (leaf files are
 * grant-only), so this is the authoritative list. Returns `[]` when the file
 * doesn't parse or declares no agents (e.g. a top-level-only policy). */
export function composeAgentNames(content: string): string[] {
  try {
    const doc = load(content);
    const agents =
      doc && typeof doc === "object"
        ? (doc as { agents?: unknown }).agents
        : undefined;
    if (!agents || typeof agents !== "object" || Array.isArray(agents))
      return [];
    return Object.keys(agents).sort();
  } catch {
    return [];
  }
}

/** Whether `content` imports `path` via an `import:` list. Falls back to a
 * textual token scan when the file doesn't parse, so a real importer with a
 * YAML quirk isn't missed. */
export function referencesImport(content: string, path: string): boolean {
  try {
    const found = new Set<string>();
    collectImports(load(content), found);
    return found.has(path);
  } catch {
    return tokenPattern(path, "").test(content);
  }
}

/** `content` with every whole-token occurrence of `oldPath` replaced by
 * `newPath`. A no-op when the path isn't referenced. */
export function rewriteImportPath(
  content: string,
  oldPath: string,
  newPath: string,
): string {
  return content.replace(
    tokenPattern(oldPath, "g"),
    (_m, pre: string) => `${pre}${newPath}`,
  );
}

/** An `import:` entry split as the SDK splits it: `caps.yaml#refunds` names
 * the export `refunds` of `caps.yaml`; with no `#` (or nothing after it) it
 * is the whole file. */
export function splitImportRef(ref: string): {
  path: string;
  name: string | null;
} {
  const at = ref.indexOf("#");
  if (at < 0) return { path: ref, name: null };
  return { path: ref.slice(0, at), name: ref.slice(at + 1) || null };
}

/** One scope an import can bring: a whole file's top level, or one export. */
export interface ImportScope {
  /** Whether it declares `boundary:`: an import may only grant, the ceiling
   * belongs to the importing file. */
  boundary: boolean;
  /** The entries of its own `import:` list, as written. */
  imports: string[];
}

/** What a file offers an importer, and what of it the SDK refuses to import
 * (hexgate/security/compose/imports.py). Its top level is the scope a
 * whole-file import brings. */
export interface ImportFacts extends ImportScope {
  /** False when it declares `agents:`: the SDK imports leaf files only. */
  leaf: boolean;
  /** The agent-level block it declares, `guards:` or `usage:`, which no
   * import may bring, whole file or export. Null when it declares neither. */
  agentLevel: "guards" | "usage" | null;
  /** The names of its `export:` block; null when the file doesn't parse, so
   * nothing can be said about them. */
  exports: string[] | null;
  /** Each export's own scope, by name. */
  exportScopes: Readonly<Record<string, ImportScope>>;
}

function asMap(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function scopeOf(map: Record<string, unknown>): ImportScope {
  return {
    // `boundary:` left empty is null, which the SDK reads as no boundary.
    boundary: map.boundary != null,
    imports: Array.isArray(map.import)
      ? map.import.filter((r): r is string => typeof r === "string")
      : [],
  };
}

function readFacts(content: string): ImportFacts {
  try {
    const map = asMap(load(content)) ?? {};
    const exp = asMap(map.export) ?? {};
    const guards = asMap(map.guards);
    return {
      ...scopeOf(map),
      leaf: map.agents === undefined,
      // An empty `guards: {}` declares nothing, for the SDK too.
      agentLevel:
        guards && Object.keys(guards).length > 0
          ? "guards"
          : map.usage != null
            ? "usage"
            : null,
      exports: Object.keys(exp).sort(),
      exportScopes: Object.fromEntries(
        Object.entries(exp).map(([name, v]) => [name, scopeOf(asMap(v) ?? {})]),
      ),
    };
  } catch {
    return {
      boundary: false,
      imports: [],
      leaf: true,
      agentLevel: null,
      exports: null,
      exportScopes: {},
    };
  }
}

/** Facts already read, by content: each keystroke asks again for every file
 * of the project, and only the one typed in has changed. */
const factsCache = new Map<string, ImportFacts>();
const FACTS_CACHE_SIZE = 500;

export function importFacts(content: string): ImportFacts {
  let facts = factsCache.get(content);
  if (!facts) {
    facts = readFacts(content);
    // The oldest first: a Map iterates in insertion order.
    if (factsCache.size >= FACTS_CACHE_SIZE) {
      factsCache.delete(factsCache.keys().next().value!);
    }
    factsCache.set(content, facts);
  }
  return facts;
}

/** The project path an `import:` entry of `fromFile` names, resolved as the
 * SDK does (hexgate/security/compose/imports.py): relative to the importing
 * file's directory, `.` and `..` folded. Null for a path the SDK refuses, an
 * absolute one or one that climbs above the project root. */
export function resolveImportPath(
  fromFile: string,
  ref: string,
): string | null {
  if (ref.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of [...fromFile.split("/").slice(0, -1), ...ref.split("/")]) {
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else if (part !== "." && part !== "") {
      parts.push(part);
    }
  }
  return parts.length ? parts.join("/") : null;
}
