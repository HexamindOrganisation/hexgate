import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, X } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import { ApiError, type PolicyFileDraft } from "@/lib/api";
import { useProjectScoped } from "@/lib/active";
import {
  useCanManagePolicy,
  useDebouncedValue,
  usePolicyCheck,
  usePolicyFiles,
  usePolicyMatrix,
  usePolicyPreview,
  useRefetchOnChange,
  useRenameFile,
  useResolvedPolicy,
  useRestoreFile,
  isStaleWrite,
} from "@/lib/policy_files";
import {
  addPendingDelete,
  forgetPendingDelete,
  usePendingDeletes,
  type PendingDelete,
} from "@/lib/pending_deletes";
import {
  lastChangeTo,
  shownChange,
  useAssistantChanges,
  useAssistantConfig,
  useAssistantStarted,
  useClosedChangeBars,
} from "@/lib/assistant";
import { agentOfTab, useProjectAgents } from "@/lib/agent_policies";
import { useEmptyFolders } from "@/lib/empty_folders";
import { useOrgs } from "@/lib/orgs";
import { composeAgentNames, referencesImport } from "@/lib/imports";
import { baseName, ENTRY_FILE, isModular } from "@/lib/file_tree";
import { useFocusShortcuts } from "@/lib/focus_mode";
import { cn } from "@/lib/utils";
import { FULL_BLEED_PAGE } from "@/lib/layout";
import { NoProjectEmptyState } from "@/components/NoProjectEmptyState";
import { Collapse } from "@/components/Collapse";
import { DocsLink } from "@/components/DocsLink";
import { DOC_PATHS } from "@/lib/docs";
import {
  ClassicProjectBanner,
  ComposeStatusBar,
} from "@/components/policy_files/ComposeStatus";
import { AgentPolicyPane } from "@/components/policy_files/AgentPolicyPane";
import { FileTree } from "@/components/policy_files/FileTree";
import { EditorPane } from "@/components/policy_files/EditorPane";
import { InspectorTabs } from "@/components/policy_files/InspectorTabs";
import { PolicyPanes } from "@/components/policy_files/PolicyPanes";
import { AssistantChangeBar } from "@/components/assistant/AssistantChangeBar";
import { AssistantPane } from "@/components/assistant/AssistantPane";
import { FirstPolicyPrompt } from "@/components/assistant/FirstPolicyPrompt";
import { Button } from "@/components/ui/button";
import { handOffComposerOf } from "@/lib/first_prompt_handoff";

const MAX_TABS = 6;

// A stable empty list so the agent-picker reconcile can compare by identity.
const EMPTY_AGENTS: string[] = [];

/** `record` without `keys`; the same object when it has none of them. */
function without<T>(
  record: Record<string, T>,
  ...keys: string[]
): Record<string, T> {
  if (!keys.some((k) => k in record)) return record;
  const next = { ...record };
  for (const k of keys) delete next[k];
  return next;
}

/**
 * Compose policy editor. Three panes: the file tree (the project's
 * `policy_file` rows as a filesystem), a CodeMirror editor for the open file,
 * and an inspector showing the composed policy per role, lints, a decision
 * tester, and the policy graph. The resolved + lints panes reflect the unsaved
 * edit live (debounced `POST /policy/preview`); Save is explicit.
 */
export function PoliciesPage() {
  const scope = useProjectScoped();
  const projectId = scope.projectId;
  const canManage = useCanManagePolicy();

  const filesQuery = usePolicyFiles(projectId);
  const files = useMemo(() => filesQuery.data ?? [], [filesQuery.data]);
  const modular = isModular(files);
  // Whether the agents' own policies apply, once the files are known: null
  // while they load or when they failed to, as the hub does. An empty list
  // there would read as "no policy.yaml" and claim they are enforced.
  const agentPoliciesEnforced = filesQuery.data ? !modular : null;

  // The open file (its name), the open tabs, and the per-file unsaved buffers.
  // A tab may name a not-yet-saved file (an "untitled" buffer) — it lives only
  // in `openTabs`/`drafts` until the first Save persists it into `files`.
  const [selection, setSelection] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // For each draft, the stored file's `text_hash` when it started (null: no
  // such file then). Save sends it, so the server refuses to overwrite a file
  // saved since (the assistant's change, another tab), and while the stored
  // file differs from it the editor says so.
  const [bases, setBases] = useState<Record<string, string | null>>({});
  // New files the user has not typed into yet (an empty "untitled" buffer).
  const [untouchedNew, setUntouchedNew] = useState<string[]>([]);
  const dirtyKeys = useMemo(() => new Set(Object.keys(drafts)), [drafts]);

  // Default the open file once files load: the entry file, else the first one.
  const active = selection ?? (modular ? ENTRY_FILE : (files[0]?.name ?? null));
  const activeTabs =
    openTabs.length || active === null ? openTabs : [active as string];
  // A tab may show an agent's own policy rather than a file (classic project):
  // `activeFile` is the open file proper, null on such a tab.
  const activeAgent = agentOfTab(active);
  const activeFile = activeAgent === null ? active : null;

  // Each agent's own policy: the tree lists them under the files, and a tab
  // shows one, read only. A classic project enforces them; a composed one
  // enforces its files instead, and keeps them as fallbacks, still listed as
  // a reference (folded, marked not enforced).
  const agentsQuery = useProjectAgents(projectId);
  const agents = agentsQuery.data;
  const ownPolicyAgents = useMemo(
    () => (agents ?? []).map((a) => a.name),
    [agents],
  );

  const openFile = useCallback((name: string) => {
    setSelection(name);
    setOpenTabs((prev) =>
      [...prev.filter((t) => t !== name), name].slice(-MAX_TABS),
    );
  }, []);

  const closeTab = useCallback(
    (name: string) => {
      // Compute the next tabs and the neighbor to select in the handler — never
      // call setSelection from inside the setOpenTabs updater (impure; React
      // StrictMode double-invokes updaters).
      const idx = openTabs.indexOf(name);
      const next = openTabs.filter((t) => t !== name);
      setOpenTabs(next);
      setSelection((sel) =>
        sel === name ? (next[Math.min(idx, next.length - 1)] ?? null) : sel,
      );
    },
    [openTabs],
  );

  // A deleted file must leave no phantom tab/selection/draft — otherwise its
  // stale buffer could be Saved and re-create the file.
  const onFileDeleted = useCallback((name: string) => {
    setUntouchedNew((prev) => prev.filter((n) => n !== name));
    setOpenTabs((prev) => prev.filter((t) => t !== name));
    setSelection((sel) => (sel === name ? null : sel));
    setDrafts((prev) => without(prev, name));
    setBases((prev) => without(prev, name));
  }, []);

  const onNewFile = useCallback(
    (name: string) => {
      setDrafts((prev) => ({ ...prev, [name]: prev[name] ?? "" }));
      // No such file yet: its first Save must not overwrite one saved since.
      setBases((prev) => (name in prev ? prev : { ...prev, [name]: null }));
      // Reopening a new file that already has a draft keeps it the user's.
      if (drafts[name] === undefined) {
        setUntouchedNew((prev) => [...prev.filter((n) => n !== name), name]);
      }
      openFile(name);
    },
    [openFile, drafts],
  );

  // A new file the user has not typed into stops being a draft once a file
  // of that name is stored, saved elsewhere (by the assistant): else its tab
  // would show the empty buffer, unsaved, over the stored file. Render-phase,
  // like the project reset.
  const storedNew = untouchedNew.filter((n) => files.some((f) => f.name === n));
  if (storedNew.length) {
    setUntouchedNew((prev) => prev.filter((n) => !storedNew.includes(n)));
    setDrafts((prev) => without(prev, ...storedNew));
    setBases((prev) => without(prev, ...storedNew));
  }

  // Empty folders live per-device (localStorage); creating a file under a
  // prefix reconciles it out of the cache automatically (see useEmptyFolders).
  const {
    folders: emptyFolders,
    addFolder,
    removeFolder,
  } = useEmptyFolders(projectId, files);

  // Rename/move a stored file, then remap any open tab/draft/selection from the
  // old name to the new one so the editor follows the file.
  const rename = useRenameFile(projectId as string);
  const onRename = useCallback(
    (oldName: string, newName: string) => {
      // The rename rewrites the `import:` refs of every importer on the server.
      // If an importer has unsaved edits open, that server rewrite would be
      // clobbered on the user's next Save (which still names the old path) —
      // leaving a dangling import. Make them save those first.
      const dirtyImporter = files.find(
        (f) => dirtyKeys.has(f.name) && referencesImport(f.content, oldName),
      );
      if (dirtyImporter) {
        toast.error(
          `Save your changes to ${dirtyImporter.name} before renaming ${oldName}`,
        );
        return;
      }
      rename.mutate(
        { oldName, newName },
        {
          onSuccess: () => {
            setOpenTabs((prev) =>
              prev.map((t) => (t === oldName ? newName : t)),
            );
            setSelection((sel) => (sel === oldName ? newName : sel));
            // No base to move: the tree bars renaming a file with a draft.
            setDrafts((prev) => {
              if (!(oldName in prev)) return prev;
              const next = { ...prev };
              next[newName] = next[oldName];
              delete next[oldName];
              return next;
            });
          },
          onError: (e) =>
            toast.error(
              e instanceof ApiError
                ? e.message
                : e instanceof Error
                  ? e.message
                  : `Could not rename ${oldName}`,
            ),
        },
      );
    },
    [rename, files, dirtyKeys],
  );

  const onPersist = useCallback(
    (key: string, text: string, dirty: boolean) => {
      // An edit or a Save: the buffer is the user's from now on.
      setUntouchedNew((prev) =>
        prev.includes(key) ? prev.filter((n) => n !== key) : prev,
      );
      setDrafts((prev) =>
        dirty ? { ...prev, [key]: text } : without(prev, key),
      );
      // A draft starts on the stored version it was typed over.
      const stored = files.find((f) => f.name === key)?.text_hash ?? null;
      setBases((prev) =>
        !dirty
          ? without(prev, key)
          : key in prev
            ? prev
            : { ...prev, [key]: stored },
      );
    },
    [files],
  );

  // Keep mine: the draft now stands over the stored version, so its next
  // Save replaces it, knowingly.
  const onKeepEdits = useCallback(
    (key: string) => {
      const stored = files.find((f) => f.name === key)?.text_hash ?? null;
      setBases((prev) => ({ ...prev, [key]: stored }));
    },
    [files],
  );

  // A Save that ended after more was typed: the draft goes on, over the
  // version that Save wrote.
  const onRebase = useCallback((key: string, hash: string) => {
    setBases((prev) => ({ ...prev, [key]: hash }));
  }, []);

  // A file deleted from the tree can be put back as it was, until its toast
  // is closed: the stored file again, and its draft in the editor over it.
  // Safe for the agents: the server deletes no file another still imports,
  // so it took part in no enforced policy. The deletes are kept outside the
  // page (lib/pending_deletes): leaving Policies, or the project, hides their
  // toasts, and coming back shows them again.

  // The project shown now, for an undo that ends after a switch.
  const projectRef = useRef(projectId);
  useEffect(() => {
    projectRef.current = projectId;
  }, [projectId]);

  const onTreeDeleted = useCallback(
    (name: string, stored: string) => {
      const wasActive = active === name;
      addPendingDelete({
        // The tree deletes only within a project, as the rename does.
        projectId: projectId as string,
        name,
        stored,
        draft:
          name in drafts
            ? { text: drafts[name], base: bases[name] }
            : undefined,
        // Its tab, or the file shown with no tab open.
        wasOpen: openTabs.includes(name) || wasActive,
        wasActive,
      });
      onFileDeleted(name);
    },
    [drafts, bases, openTabs, active, projectId, onFileDeleted],
  );

  const { mutate: restoreFile } = useRestoreFile();
  const undo = useCallback(
    (p: PendingDelete) => {
      // Gone from the list at once, so it isn't shown again while it runs.
      forgetPendingDelete(p.id);
      restoreFile(
        { projectId: p.projectId, name: p.name, content: p.stored },
        {
          onSuccess: () => {
            toast.success(`Restored ${p.name}`);
            if (projectRef.current !== p.projectId) return;
            // A draft of a new file of that name, opened since, stays: it is
            // the newer work, and its null base flags the file stored again.
            const draft = p.draft;
            if (draft !== undefined) {
              setDrafts((prev) =>
                p.name in prev ? prev : { ...prev, [p.name]: draft.text },
              );
              setBases((prev) =>
                p.name in prev ? prev : { ...prev, [p.name]: draft.base },
              );
            }
            if (p.wasOpen) {
              setOpenTabs((prev) =>
                prev.includes(p.name)
                  ? prev
                  : [...prev, p.name].slice(-MAX_TABS),
              );
            }
            if (p.wasActive) setSelection(p.name);
          },
          onError: (e) => {
            if (isStaleWrite(e)) {
              toast.error(
                `${p.name} was created again since: not restored, nothing overwritten`,
              );
              return;
            }
            toast.error(
              e instanceof ApiError ? e.message : `Could not restore ${p.name}`,
            );
            // Still deleted: Undo can be tried again.
            addPendingDelete(p);
          },
        },
      );
    },
    [restoreFile],
  );

  // One toast per delete this project can still undo, while the page shows
  // it. Closing one forgets its delete; hiding them here, on leaving the page
  // or the project, does not.
  const pending = usePendingDeletes(projectId);
  // The toast shown for each pending delete: a new id each time it is shown,
  // since sonner keeps a hidden toast's id as closed for a while.
  const shownToasts = useRef(new Map<string, string>());
  const hiding = useRef(new Set<string>());
  const showCount = useRef(0);
  useEffect(() => {
    for (const p of pending) {
      if (shownToasts.current.has(p.id)) continue;
      showCount.current += 1;
      const toastId = `${p.id}-${showCount.current}`;
      shownToasts.current.set(p.id, toastId);
      toast(`Deleted ${p.name}`, {
        id: toastId,
        duration: Infinity,
        closeButton: true,
        action: { label: "Undo", onClick: () => undo(p) },
        onDismiss: () => {
          if (hiding.current.delete(toastId)) return;
          shownToasts.current.delete(p.id);
          forgetPendingDelete(p.id);
        },
      });
    }
  }, [pending, undo]);
  useEffect(() => {
    const shown = shownToasts.current;
    const hidden = hiding.current;
    return () => {
      for (const toastId of shown.values()) {
        hidden.add(toastId);
        toast.dismiss(toastId);
      }
      shown.clear();
    };
  }, [projectId]);

  // The editor's unsaved overlay (null = clean or unparseable) + whether the
  // buffer parses client-side (gates the server preview round-trip).
  const [draft, setDraft] = useState<PolicyFileDraft | null>(null);
  const [draftParses, setDraftParses] = useState(true);
  const onDraftChange = useCallback(
    (next: PolicyFileDraft | null, parses: boolean) => {
      setDraft(next);
      setDraftParses(parses);
    },
    [],
  );

  // Which executing agent's column the Resolved tab + preview inspect. "*" is
  // the generic view; a named agent shows its own composed policy. A hub link
  // opens on its agent (`?agent=`).
  const [params] = useSearchParams();
  const [inspectAgent, setInspectAgent] = useState<string>(
    () => params.get("agent") || "*",
  );

  // A project switch must not carry another project's tabs/edits over — else a
  // Save could write project A's buffer into B. Reset all local editor state via
  // the render-phase "adjust state when a prop changes" pattern (no effect, so
  // the reset lands in the same render as the switch — no stale-tab flash).
  const [scopedProject, setScopedProject] = useState(projectId);
  if (projectId !== scopedProject) {
    setScopedProject(projectId);
    setSelection(null);
    setOpenTabs([]);
    setDrafts({});
    setBases({});
    setUntouchedNew([]);
    // The first project to resolve keeps the hub link's agent.
    setInspectAgent(scopedProject == null ? params.get("agent") || "*" : "*");
    setDraft(null);
    setDraftParses(true);
  }

  // A change the assistant saved rewrites stored files: refetch them, and a
  // clean buffer shows the new text. One with unsaved edits keeps them.
  const assistantChanges = useAssistantChanges(projectId);
  useRefetchOnChange(projectId, assistantChanges.at(-1)?.change_id ?? null);
  const closedBars = useClosedChangeBars(projectId);
  // The bar over the open file, and the lines its change wrote, show together.
  // On a file only: an agent's tab (`agent:<name>`) is no file.
  const lastToActive =
    activeFile === null ? null : lastChangeTo(assistantChanges, activeFile);
  const changeShown =
    activeFile === null
      ? null
      : shownChange({
          last: lastToActive,
          file: activeFile,
          storedHash: files.find((f) => f.name === activeFile)?.text_hash,
          dirty: dirtyKeys.has(activeFile),
          closed: closedBars.closed,
        });

  const debouncedDraft = useDebouncedValue(draft, 600);
  const draftActive = draft !== null;
  const previewEnabled = draftParses && debouncedDraft !== null;
  const preview = usePolicyPreview(
    projectId,
    debouncedDraft,
    inspectAgent,
    previewEnabled,
  );
  // Only a compose project has a composed policy to resolve/lint — skip the
  // round-trips (and resolve's 422) on classic projects.
  const storedResolve = useResolvedPolicy(
    projectId,
    undefined,
    inspectAgent,
    modular,
  );
  const check = usePolicyCheck(projectId, modular);

  const usePreviewData = draftActive && !!preview.data;
  const resolved = usePreviewData ? preview.data?.resolved : storedResolve.data;
  // The grid's matrix follows the same draft-or-saved switch as `resolved`.
  const storedMatrix = usePolicyMatrix(projectId, inspectAgent, modular);
  // null = failed, so the grid says so instead of loading forever. A failed
  // refresh counts too: the last grid may predate a save.
  const matrix = usePreviewData
    ? preview.data?.matrix
    : storedMatrix.isError
      ? null
      : storedMatrix.data;
  // While the open file has unsaved edits, its lints are the preview's (kept
  // from the last one while the next computes). A draft that doesn't parse
  // gets no preview: it shows its parse error alone, never the saved
  // version's lints, which describe text no longer there.
  const activeDirty = active !== null && dirtyKeys.has(active);
  const lints = useMemo(() => {
    if (activeDirty && !draftParses) return [];
    return (usePreviewData ? preview.data : check.data)?.lints ?? [];
  }, [activeDirty, draftParses, usePreviewData, preview.data, check.data]);
  // Only a link error means the policy doesn't compose. Other error-severity
  // findings (a guard typo) still leave a composed policy to inspect and test.
  const resolves = lints.every((l) => l.code !== "link-error");

  // The agents the Resolved/preview column can inspect: every agent declared in
  // the entry file, plus the "*" generic view. Prefer the entry's unsaved buffer
  // (whichever tab is active) so a just-added agent shows up before Save; a
  // missing key means untouched, so fall back to the saved content ("" is a real
  // empty new file). Debounced so we parse settled text, not every keystroke.
  const entryContent =
    drafts[ENTRY_FILE] ??
    files.find((f) => f.name === ENTRY_FILE)?.content ??
    "";
  const debouncedEntry = useDebouncedValue(entryContent, 400);
  const parsedAgents = useMemo(
    () => composeAgentNames(debouncedEntry),
    [debouncedEntry],
  );
  // Keep the last good list while the entry is mid-edit: transiently unparseable
  // YAML parses to [], which would collapse the picker. Only clear it when the
  // entry genuinely has no `agents:` block, not on a keystroke that momentarily
  // breaks the document. Adjust-state-during-render (no effect); EMPTY_AGENTS is
  // a stable reference so the reconcile can compare by identity and settle.
  const [agentNames, setAgentNames] = useState<string[]>(parsedAgents);
  const nextAgents =
    parsedAgents.length > 0
      ? parsedAgents
      : /^\s*agents\s*:/m.test(debouncedEntry)
        ? agentNames
        : EMPTY_AGENTS;
  if (nextAgents !== agentNames) setAgentNames(nextAgents);

  useFocusShortcuts(projectId);

  // A project with no policy file and no file being written talks to the
  // assistant in the page itself, the inspector hidden: one centred box at
  // first, then, from the first message, a big chat whose composer has gone
  // down to the bottom. The first file (the assistant's, or one written by
  // hand) brings the usual three panes back, the chat moving to the
  // Assistant tab.
  const assistantConfig = useAssistantConfig(projectId);
  const orgs = useOrgs();
  const chatStarted = useAssistantStarted(projectId);
  const noFile = files.length === 0 && activeTabs.length === 0;
  // The assistant can answer only when the platform runs it and the
  // organization hasn't turned it off: otherwise the usual page, as before.
  const assistantOn =
    (assistantConfig.data?.enabled ?? false) &&
    assistantConfig.data?.mode !== "off";
  // The files were read at least once. Until then an empty list means nothing:
  // a failed read must not pass for a blank project, whose prompt (or its
  // "write policy.yaml by hand") would replace the policy that is there. A
  // failed refetch keeps the files it had, and the page with them.
  const filesKnown = filesQuery.data !== undefined;
  const filesFailed = filesQuery.isError && !filesKnown;
  const blankAssistant = filesKnown && noFile && canManage && assistantOn;
  // With no file, which page to show waits on whether the user may edit and,
  // if so, whether the assistant is on: until then the page keeps loading
  // rather than flash the usual panes ("No file open.") it would undo. Only
  // the first answer is waited for: once a query has failed, the usual panes
  // show (the assistant counts as off). Waiting again on its refetch, which
  // the inspector's own observer starts when the panes mount, would loop the
  // page between loading and the panes for as long as the endpoint fails.
  const firstAnswer = (q: { isPending: boolean; errorUpdateCount: number }) =>
    q.isPending && q.errorUpdateCount === 0;
  const decidingBlank =
    filesKnown &&
    noFile &&
    (firstAnswer(orgs) || (canManage && firstAnswer(assistantConfig)));
  // An agent's tab is never the assistant's open file (its key isn't a path).
  const editorState = { open_file: activeFile, unsaved: [...dirtyKeys] };

  // What the page shows of the blank project. It follows `blankAssistant` at
  // once coming in (the first file: the inspector's own entrance), on a load
  // and on a project switch; but a project becoming blank again in place
  // (the last tab closed, a generated policy's) first has the inspector
  // widen over the editor, back to the tree's border, and only then shows
  // the big chat (or the prompt) where it ends.
  const [shownBlank, setShownBlank] = useState(blankAssistant);
  const [shownFor, setShownFor] = useState(projectId);
  // Loading now, or in the last render: no panes were up to widen, so the
  // page that loads shows at once.
  const settling = filesQuery.isLoading || decidingBlank;
  const [wasSettling, setWasSettling] = useState(settling);
  if (wasSettling !== settling) setWasSettling(settling);
  const atOnce =
    !blankAssistant || shownFor !== projectId || settling || wasSettling;
  // The project whose prompt, when it next shows, replaces something on
  // screen and fades in: the panel it comes back from, or the big chat a
  // New chat empties. A load or a project switch replaces nothing there, so
  // the prompt just shows; a switch clears it.
  const [promptFadesFor, setPromptFadesFor] = useState<string | null>(null);
  const [wasStarted, setWasStarted] = useState(chatStarted);
  if (wasStarted !== chatStarted) {
    setWasStarted(chatStarted);
    // A New chat, on this project (a switch empties the chat too).
    if (!chatStarted && shownFor === projectId) setPromptFadesFor(projectId);
  }
  if (shownFor !== projectId) {
    setShownFor(projectId);
    setPromptFadesFor(null);
  }
  // "Loading policy…" on screen (a project not cached yet): the prompt
  // replaces it, so it fades in.
  if (settling && projectId && promptFadesFor !== projectId) {
    setPromptFadesFor(projectId);
  }
  if (atOnce && shownBlank !== blankAssistant) setShownBlank(blankAssistant);
  const leavingToBlank = blankAssistant && !shownBlank;
  const onInspectorExpanded = useCallback(() => {
    // No chat yet: the centred prompt comes back, its composer flying up
    // from the panel's (useComposerFlight), as it flew down on the way in.
    if (!chatStarted && projectId) {
      handOffComposerOf(
        document.querySelector<HTMLElement>('[data-composer="panel"]')
          ?.firstElementChild as HTMLElement | null | undefined,
        projectId,
      );
    }
    setPromptFadesFor(projectId);
    setShownBlank(true);
  }, [chatStarted, projectId]);

  if (scope.status === "no-project") {
    return <NoProjectEmptyState resource="policies" />;
  }

  const loading = filesQuery.isLoading || decidingBlank;

  return (
    // Recessed page ground with a floating, softly-rounded editor card. Panes
    // are separated by background shade, not hard border lines (the VSCode
    // "shades, not rules" feel).
    <div className={cn(FULL_BLEED_PAGE, "overflow-hidden bg-muted/20 p-3")}>
      <div className="flex h-full flex-col overflow-hidden rounded-xl border border-border/60 bg-card shadow-sm">
        {/* Classic projects need the CTA up top; compose-active ones get a
            quiet status strip at the bottom instead (see below). Each folds
            away or unfolds when a project changes kind (a blank project's
            first file), so the panes slide rather than jump. The banner opens
            only once the files are known: a failed load says nothing. */}
        {!loading && (
          <Collapse open={agentPoliciesEnforced === true}>
            <ClassicProjectBanner
              trailing={
                <DocsLink path={DOC_PATHS.policies} label="Policy docs" />
              }
            />
          </Collapse>
        )}

        {loading || !projectId ? (
          <div className="flex-1 grid place-items-center text-sm text-muted-foreground">
            {scope.status === "loading" || loading
              ? "Loading policy…"
              : "No project selected."}
          </div>
        ) : filesFailed ? (
          // No tree, no editor, no assistant: nothing can be created or
          // saved over files the page could not read.
          <div className="flex-1 grid place-items-center px-6 text-center">
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Couldn&apos;t load this project&apos;s policy files.
              </p>
              <Button
                size="sm"
                variant="outline"
                className="cursor-pointer"
                // Trying again, the page shows "Loading policy…" (the query
                // is pending again, having no files).
                onClick={() => filesQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          </div>
        ) : (
          <>
            <PolicyPanes
              tree={
                <FileTree
                  files={files}
                  emptyFolders={emptyFolders}
                  selected={active}
                  onSelect={openFile}
                  onNewFile={onNewFile}
                  onDeleted={onTreeDeleted}
                  onAddFolder={addFolder}
                  onRemoveFolder={removeFolder}
                  onRename={onRename}
                  projectId={projectId}
                  canManage={canManage}
                  dirtyKeys={dirtyKeys}
                  agents={ownPolicyAgents}
                  agentPoliciesEnforced={agentPoliciesEnforced}
                />
              }
              editor={
                <>
                  <div
                    className={cn(
                      "scrollbar-hover flex shrink-0 items-center gap-1 overflow-x-auto px-2 py-1",
                      // No tab can open in a blank project: the big chat
                      // starts at the top, level with the panel it hands to.
                      shownBlank && "hidden",
                    )}
                  >
                    {activeTabs.map((tab) => {
                      const isActive = active === tab;
                      const isDirty = dirtyKeys.has(tab);
                      const tabAgent = agentOfTab(tab);
                      return (
                        <div
                          key={tab}
                          onClick={() => setSelection(tab)}
                          title={
                            tabAgent !== null ? `${tabAgent}'s own policy` : tab
                          }
                          className={cn(
                            // Only the active tab carries a rounded border;
                            // inactive tabs are borderless and muted.
                            // shrink-0 keeps tabs at their natural width so the
                            // row overflows (and scrolls) instead of squishing.
                            "group flex max-w-[180px] min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors",
                            isActive
                              ? "border-border text-foreground"
                              : "border-transparent text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {tabAgent !== null && (
                            <Bot className="size-3 shrink-0" />
                          )}
                          <span className="truncate">
                            {tabAgent ?? baseName(tab)}
                          </span>
                          {isDirty && (
                            <span
                              className="size-1.5 shrink-0 rounded-full bg-approval group-hover:hidden"
                              title="Unsaved changes"
                            />
                          )}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              closeTab(tab);
                            }}
                            title="Close tab"
                            className={cn(
                              "shrink-0 rounded p-0.5 hover:bg-accent",
                              isDirty
                                ? "hidden group-hover:block"
                                : "opacity-0 group-hover:opacity-100",
                            )}
                          >
                            <X className="size-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  <AssistantChangeBar
                    shown={changeShown}
                    onDismiss={closedBars.close}
                  />
                  <div className="flex-1 overflow-hidden">
                    {shownBlank && chatStarted ? (
                      <AssistantPane
                        // A draft belongs to its project: another starts empty.
                        key={projectId}
                        projectId={projectId}
                        editor={editorState}
                        layout="wide"
                      />
                    ) : shownBlank ? (
                      <FirstPolicyPrompt
                        // A draft belongs to its project, as in the chats:
                        // another blank project starts empty, so Enter can't
                        // send it there.
                        key={projectId}
                        projectId={projectId}
                        editor={editorState}
                        onWriteByHand={() => onNewFile(ENTRY_FILE)}
                        // Back from the panel or the big chat, it fades in;
                        // on a load or another project, it is just there.
                        fadeIn={promptFadesFor === projectId}
                      />
                    ) : activeAgent !== null ? (
                      <AgentPolicyPane
                        name={activeAgent}
                        agent={agents?.find((a) => a.name === activeAgent)}
                        loading={agentsQuery.isPending}
                        failed={agentsQuery.isError}
                        enforced={agentPoliciesEnforced}
                      />
                    ) : active === null ? (
                      <div className="h-full grid place-items-center px-6 text-center">
                        {/* Not while the inspector widens over it, on its
                            way to the big chat: it would flash past. */}
                        <p
                          className={cn(
                            "text-xs text-muted-foreground",
                            leavingToBlank && "invisible",
                          )}
                        >
                          No file open. Add a{" "}
                          <span className="font-mono">{ENTRY_FILE}</span> to
                          start the compose policy.
                        </p>
                      </div>
                    ) : (
                      <EditorPane
                        // Remount on a project switch so no dirty buffer from the
                        // previous project survives into this one (a same-name entry
                        // file wouldn't otherwise reset the pane, and Save would then
                        // write project A's text into project B).
                        key={projectId}
                        projectId={projectId}
                        name={active}
                        files={files}
                        lints={lints}
                        canManage={canManage}
                        onDraftChange={onDraftChange}
                        drafts={drafts}
                        onPersist={onPersist}
                        assistantChange={changeShown?.change.change_id ?? null}
                        base={bases[active]}
                        onKeepEdits={onKeepEdits}
                        onRebase={onRebase}
                        onFileGone={onFileDeleted}
                        lastAssistantChange={lastToActive}
                        onOpenFile={openFile}
                      />
                    )}
                  </div>
                </>
              }
              scope={projectId}
              hideInspector={shownBlank}
              expandInspector={leavingToBlank}
              onInspectorExpanded={onInspectorExpanded}
              inspector={
                <InspectorTabs
                  projectId={projectId}
                  resolved={resolved}
                  matrix={matrix}
                  lints={lints}
                  draft={draftActive ? draft : null}
                  resolves={resolves}
                  modular={modular}
                  previewing={draftActive && preview.isFetching}
                  agentNames={agentNames}
                  inspectAgent={inspectAgent}
                  onInspectAgentChange={setInspectAgent}
                  editor={editorState}
                />
              }
            />
            <Collapse open={modular}>
              <ComposeStatusBar
                trailing={
                  <DocsLink
                    path={DOC_PATHS.policies}
                    label="Policy docs"
                    compact
                  />
                }
              />
            </Collapse>
          </>
        )}
      </div>
    </div>
  );
}
