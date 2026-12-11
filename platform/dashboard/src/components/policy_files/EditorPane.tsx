import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { load, YAMLException } from "js-yaml";
import { RotateCcw, Save } from "lucide-react";

import {
  ApiError,
  type PolicyFileDraft,
  type PolicyFileRead,
  type PolicyLint,
  type PolicyValidationError,
} from "@/lib/api";
import { useChangedLines, useUpsertFile } from "@/lib/policy_files";
import { lintToLine } from "@/lib/file_tree";
import { importFacts, type ImportFacts } from "@/lib/imports";
import { PolicyEditor } from "@/components/PolicyEditor";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface ClientParse {
  ok: boolean;
  /** 1-based line of the parse error, when the exception carries a mark. */
  error: { line: number | null; message: string } | null;
}

function clientParse(text: string): ClientParse {
  try {
    load(text);
    return { ok: true, error: null };
  } catch (e) {
    if (e instanceof YAMLException) {
      const line = e.mark ? e.mark.line + 1 : null;
      return { ok: false, error: { line, message: e.reason || e.message } };
    }
    return { ok: false, error: { line: null, message: String(e) } };
  }
}

export function EditorPane({
  projectId,
  name,
  files,
  lints,
  canManage,
  onDraftChange,
  drafts,
  onPersist,
  assistantChange = null,
  onOpenFile,
}: {
  projectId: string;
  /** The open file's full name (its key). */
  name: string;
  files: PolicyFileRead[];
  lints: PolicyLint[];
  canManage: boolean;
  onDraftChange: (draft: PolicyFileDraft | null, parses: boolean) => void;
  // Per-file unsaved buffers (keyed by file name), lifted to the page so edits
  // survive switching files. `onPersist` stores/clears an entry as the buffer
  // changes; `dirty` is whether it differs from the saved text.
  drafts: Record<string, string>;
  onPersist: (key: string, text: string, dirty: boolean) => void;
  /** The change whose lines to mark, while its bar shows over this file. */
  assistantChange?: string | null;
  /** Opens a file in a tab: a Ctrl/⌘ click on an `import:` path calls it. */
  onOpenFile?: (name: string) => void;
}) {
  const upsert = useUpsertFile(projectId);
  const assistantLines = useChangedLines(projectId, assistantChange, name);

  // Authoritative stored text for the open file ("" for a not-yet-saved one).
  const saved = useMemo(
    () => files.find((f) => f.name === name)?.content ?? "",
    [files, name],
  );

  // Stored files and unsaved new ones, an import may name either, each read
  // from its unsaved buffer when it has one.
  const importFiles = useMemo(() => {
    const out = new Map<string, ImportFacts>();
    for (const f of files) {
      out.set(f.name, importFacts(drafts[f.name] ?? f.content));
    }
    for (const [n, text] of Object.entries(drafts)) {
      if (!out.has(n)) out.set(n, importFacts(text));
    }
    return out;
  }, [files, drafts]);

  const [draft, setDraft] = useState(() => drafts[name] ?? saved);
  // The server's message from the last failed Save (422 invalid / 409 breaks
  // resolution), shown inline until the buffer changes or a Save succeeds.
  const [saveError, setSaveError] = useState<string | null>(null);

  // Re-sync the buffer via the render-phase "adjust state when a prop changes"
  // pattern (no effect, so the reset lands in the same render as the switch).
  // On a file switch, load the newly-selected file's persisted buffer or its
  // stored text. On a background refetch of the SAME file, only adopt the new
  // server copy when the buffer is clean — never clobber unsaved edits.
  const [syncKey, setSyncKey] = useState(name);
  const [syncSaved, setSyncSaved] = useState(saved);
  if (name !== syncKey) {
    setSyncKey(name);
    setSyncSaved(saved);
    setDraft(drafts[name] ?? saved);
    setSaveError(null);
  } else if (saved !== syncSaved) {
    // A buffer the page holds a draft for is the user's, even when it matches
    // the old base (a new file typed into and emptied again).
    const wasClean = draft === syncSaved && !(name in drafts);
    setSyncSaved(saved);
    if (wasClean) setDraft(saved);
  }

  // A not-yet-saved file (a "new" tab, absent from `files`) is always dirty —
  // it needs a Save to exist at all — so an intentionally-empty new file can be
  // created and its Save/badge stay consistent with the tree's unsaved dot.
  const isNew = useMemo(
    () => !files.some((f) => f.name === name),
    [files, name],
  );
  const dirty = isNew || draft !== saved;
  const parse = useMemo(() => clientParse(draft), [draft]);

  // Publish the live overlay up so the inspector previews the unsaved edit.
  // Clean or unparseable → no overlay (the inspector shows stored state; the
  // parse error renders inline here).
  useEffect(() => {
    if (!dirty || !parse.ok) {
      onDraftChange(null, parse.ok);
      return;
    }
    onDraftChange({ name, content: draft }, true);
  }, [draft, dirty, parse.ok, name, onDraftChange]);

  // Gone (an agent's tab opened in its place, no file open): take the
  // overlay back, so the inspector shows the stored files again rather than
  // the buffer of a file no longer on screen, or no longer in the project.
  // Reopening the file publishes it again.
  useEffect(() => () => onDraftChange(null, true), [onDraftChange]);

  const handleChange = (next: string) => {
    setDraft(next);
    setSaveError(null);
    // A new file is dirty until its first Save even when its buffer is empty —
    // mirror the `dirty` rule above so the tree's unsaved dot stays in sync.
    onPersist(name, next, isNew || next !== saved);
  };

  // Semantic lints for THIS file, anchored to the tool's line. Whole-file and
  // cross-role lints have no line and surface in the inspector's Lints tab.
  // A composition error carries no source but names its file first, as the
  // SDK writes it (`policy.yaml: …`): it counts for that file, so a draft
  // that stops composing says why here, not only in the Lints tab.
  const fileLints = useMemo<PolicyLint[]>(
    () =>
      lints.filter(
        (l) =>
          l.source === name ||
          (l.source === null &&
            typeof l.message === "string" &&
            l.message.startsWith(`${name}: `)),
      ),
    [lints, name],
  );

  const diagnostics = useMemo<PolicyValidationError[]>(() => {
    const out: PolicyValidationError[] = [];
    if (parse.error) {
      out.push({
        role: null,
        tool: null,
        line: parse.error.line,
        message: parse.error.message,
      });
    }
    for (const l of fileLints) {
      const line = lintToLine(draft, l);
      if (line)
        out.push({
          role: l.role,
          tool: l.tool,
          line,
          message: l.message,
          severity: l.severity,
        });
    }
    return out;
  }, [parse.error, fileLints, draft]);

  // Everything to list in the inline banner: the client parse error, the last
  // Save error (422/409), and ALL this-file lints — including semantic ones
  // that can't be pinned to a line, so a file-level error is visible next to
  // the code, not only in the inspector's Lints tab.
  const bannerItems = useMemo(() => {
    const out: { line: number | null; message: string }[] = [];
    if (parse.error) {
      out.push({ line: parse.error.line, message: parse.error.message });
    }
    if (saveError) out.push({ line: null, message: saveError });
    for (const l of fileLints) {
      out.push({ line: lintToLine(draft, l), message: l.message });
    }
    return out;
  }, [parse.error, saveError, fileLints, draft]);

  // The banner takes the colour of the worst it lists: red for an error
  // (a parse or save failure counts), amber for a warning, blue when it holds
  // only info, the blue of CodeMirror's info marker in the gutter.
  const bannerLevel: "error" | "warning" | "info" =
    !parse.ok || !!saveError || fileLints.some((l) => l.severity === "error")
      ? "error"
      : fileLints.some((l) => l.severity === "warning")
        ? "warning"
        : "info";

  function handleSave() {
    upsert.mutate(
      { name, content: draft },
      {
        onSuccess: () => {
          setSaveError(null);
          onPersist(name, draft, false);
          toast.success(`Saved ${name}`);
        },
        onError: (e) => {
          // Surface the server's 422 (invalid) / 409 (breaks resolution)
          // message inline in the diagnostics bar, not just a transient toast.
          const msg = e instanceof ApiError ? e.message : "Could not save";
          setSaveError(msg);
          toast.error(msg);
        },
      },
    );
  }

  const saving = upsert.isPending;

  return (
    <div className="flex h-full flex-col bg-editor">
      {/* Thin toolbar — the file name already lives in the tab, so this is just
          the save affordance. Only editors get it; viewers see the editor at
          full height. */}
      {canManage && (
        <div className="flex items-center justify-end gap-1.5 px-2 py-1">
          {dirty && (
            <span className="mr-auto inline-flex items-center gap-1.5 text-[11px] text-approval">
              <span className="size-1.5 rounded-full bg-approval" />
              Unsaved changes
            </span>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setDraft(saved);
              setSaveError(null);
              onPersist(name, saved, false);
            }}
            disabled={!dirty || saving}
            className="h-7 gap-1.5"
            title="Discard unsaved changes"
          >
            <RotateCcw className="size-3.5" />
            Discard
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={!dirty || saving}
            className="h-7 gap-1.5"
          >
            <Save className="size-3.5" />
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      )}
      <PolicyEditor
        value={draft}
        onChange={handleChange}
        diagnostics={diagnostics}
        assistantLines={assistantLines}
        importFrom={name}
        importFiles={importFiles}
        onOpenImport={onOpenFile}
        readOnly={!canManage}
        className="flex-1 overflow-hidden"
      />
      {/* Diagnostics as a bottom status bar (VSCode "problems"), so appearing/
          clearing them never shifts the editor content down from the top. */}
      {bannerItems.length > 0 && (
        <div
          className={cn(
            "shrink-0 max-h-28 overflow-y-auto scrollbar-thin px-4 py-1.5 text-xs border-t font-mono space-y-0.5",
            {
              error: "bg-deny/5 border-deny/30 text-deny",
              warning: "bg-approval/5 border-approval/30 text-approval",
              info: "bg-[#77e]/5 border-[#77e]/30 text-[#77e]",
            }[bannerLevel],
          )}
        >
          {bannerItems.map((d, i) => (
            <div key={i}>
              {d.line ? `L${d.line} — ` : ""}
              {d.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
