/**
 * Compose policy-editor hooks. React Query reads + mutations over the
 * `api.*PolicyFile*` / `api.resolvePolicy` / `api.policyGraph` / `api.testPolicy`
 * calls (all through the shared `request()` helper, so a 401 bounces to
 * /sign-in and error detail is extracted centrally).
 *
 * The file store is the source of truth; the resolved policy, graph, and lints
 * are derived. Every write invalidates the derived reads so the inspector
 * reconciles to stored state after a Save. The live preview (`usePolicyPreview`)
 * is a separate, debounced read of an unsaved draft — it never writes.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  keepPreviousData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { useActive } from "./active";
import {
  api,
  ApiError,
  type ChangeRead,
  type PolicyFileDraft,
  type PolicyFileRead,
  type PolicyMatrixCell,
} from "./api";
import { referencesImport, rewriteImportPath } from "./imports";
import { changedLines } from "./line_diff";
import { useOrgs } from "./orgs";

// Re-export the wire types so component imports (`@/lib/policy_files`) resolve
// without also reaching into `@/lib/api`.
export type { PolicyFileRead, PolicyLint, ResolvedPolicy } from "./api";

const filesKey = (pid: string) => ["policy-files", pid] as const;
const matrixKey = (pid: string, agent: string, tools: string[]) =>
  ["policy-resolve", pid, "matrix", agent, tools] as const;
const resolveKey = (pid: string, role: string | null, agent: string | null) =>
  ["policy-resolve", pid, role, agent] as const;
const checkKey = (pid: string) => ["policy-check", pid] as const;
const changeKey = (pid: string, id: string) =>
  ["policy-change", pid, id] as const;

/** Retry only transient errors: a 4xx answer stays the answer. */
const retryTransient = (n: number, err: unknown) =>
  !(err instanceof ApiError && err.status < 500) && n < 2;

type Invalidate = Parameters<QueryClient["invalidateQueries"]>[1];

/** Bust every derived read for a project after a write. The stored files are
 * authoritative; resolve/graph/check/preview all recompute from them. */
function invalidateDerived(qc: QueryClient, pid: string, opts?: Invalidate) {
  qc.invalidateQueries({ queryKey: ["policy-resolve", pid] }, opts);
  qc.invalidateQueries({ queryKey: ["policy-graph", pid] }, opts);
  qc.invalidateQueries({ queryKey: checkKey(pid) }, opts);
  qc.invalidateQueries({ queryKey: ["policy-preview", pid] }, opts);
}

/** Refetch the files themselves, written outside this cache, and every read
 * derived from them. */
function invalidateFiles(qc: QueryClient, pid: string, opts?: Invalidate) {
  qc.invalidateQueries({ queryKey: filesKey(pid) }, opts);
  invalidateDerived(qc, pid, opts);
}

/** Every compose file in the project. Disabled while `projectId` is null so
 * pages can pass the resolved scope id directly. */
export function usePolicyFiles(projectId: string | null) {
  return useQuery({
    queryKey: filesKey(projectId as string),
    queryFn: () => api.listPolicyFiles(projectId as string),
    enabled: !!projectId,
    staleTime: 30_000,
  });
}

/** One applied change, read back whole. A change row never changes once
 * written, so it is fetched once; a null `changeId` reads nothing. */
export function usePolicyChange(projectId: string, changeId: string | null) {
  return useQuery<ChangeRead>({
    queryKey: changeKey(projectId, changeId ?? ""),
    queryFn: () => api.getPolicyChange(projectId, changeId!),
    enabled: changeId !== null,
    retry: retryTransient,
    staleTime: Infinity,
  });
}

/** The lines of `file` that the stored change `changeId` added or rewrote,
 * 1-based; null while no change is given or its text has not loaded. */
export function useChangedLines(
  projectId: string,
  changeId: string | null,
  file: string,
): readonly number[] | null {
  const stored = usePolicyChange(projectId, changeId);
  const written = stored.data?.files.find((f) => f.name === file);
  return useMemo(
    () =>
      written
        ? changedLines(written.before_content, written.after_content)
        : null,
    [written],
  );
}

/** The last change each project's files were refetched for. Module-level,
 * so a remount of the page does not refetch again for a change it handled. */
const refetchedFor = new Map<string, string>();

/** Refetch the project's files, and every read derived from them, once per
 * change saved elsewhere (by the assistant); a change that landed while the
 * page was away is caught up on mount. A clean editor buffer then shows the
 * new text by itself. */
export function useRefetchOnChange(
  projectId: string | null,
  changeId: string | null,
) {
  const qc = useQueryClient();
  const mounting = useRef(true);
  useEffect(() => {
    const catchUp = mounting.current;
    mounting.current = false;
    if (!projectId || !changeId || refetchedFor.get(projectId) === changeId)
      return;
    refetchedFor.set(projectId, changeId);
    // At mount, a read in flight is the mount's own, sent after the change:
    // reuse it rather than send a second. A live change cancels a read in
    // flight, which may predate the write, and reads again.
    invalidateFiles(qc, projectId, { cancelRefetch: !catchUp });
  }, [qc, projectId, changeId]);
}

/** Chip / cell colours for an engine matrix mode. */
export const MATRIX_MODE_TONE: Record<PolicyMatrixCell["mode"], string> = {
  allow: "bg-muted text-foreground",
  deny: "bg-deny/15 text-deny",
  approval: "bg-approval/15 text-approval",
};

/** Roles x tools for one executing agent, as the engine tabulates it. Keyed
 * under "policy-resolve" so a save's `invalidateDerived` refreshes it too. */
export function usePolicyMatrix(
  projectId: string | null,
  agent: string,
  enabled = true,
  tools: string[] = [],
) {
  return useQuery({
    queryKey: matrixKey(projectId as string, agent, tools),
    queryFn: () => api.getPolicyMatrix(projectId as string, agent, tools),
    // Classic (non-compose) projects have no matrix; don't fire the 422.
    enabled: !!projectId && enabled,
    // A policy that doesn't compose stays a 422; retry only transient errors.
    retry: retryTransient,
    // No placeholder: another agent's verdicts must never stand in for this
    // one's. Cached, so switching back to an agent shows its grid at once.
    staleTime: 15_000,
  });
}

/** The composed effective policy, per role (all roles, or just `role`), for one
 * executing agent (`agent`, default the generic `"*"` column). */
export function useResolvedPolicy(
  projectId: string | null,
  role?: string,
  agent?: string,
  enabled = true,
) {
  return useQuery({
    queryKey: resolveKey(projectId as string, role ?? null, agent ?? null),
    queryFn: () => api.resolvePolicy(projectId as string, role, agent),
    // Skip on classic (non-compose) projects — there's no composed policy to
    // resolve, so the request is wasted and 422s.
    enabled: !!projectId && enabled,
    // 422 when the files don't compose — surfaced via `usePolicyCheck`; don't
    // hammer the endpoint retrying an unresolvable set.
    retry: false,
    // Keep the previous result on screen while the key changes (e.g. an agent
    // switch), so callers that derive roles from it don't transiently empty and
    // fall back to stale/wrong data mid-refetch — but only within the same
    // project. A project switch must not carry the old project's roles over
    // (callers like Graph/Playground derive their role pickers straight from
    // this and have no scope reset of their own).
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey?.[1] === projectId ? prev : undefined,
    staleTime: 15_000,
  });
}

/** Lints over the composed project (diagnostics-as-data, always 200). */
export function usePolicyCheck(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: checkKey(projectId as string),
    queryFn: () => api.checkPolicy(projectId as string),
    enabled: !!projectId && enabled,
    staleTime: 15_000,
  });
}

/** The resolved policy as a node/edge graph (agents, tools, reach/admission),
 * for one role or the union across roles. */
export function usePolicyGraph(
  projectId: string | null,
  role?: string,
  enabled = true,
) {
  return useQuery({
    queryKey: ["policy-graph", projectId as string, role ?? null],
    queryFn: () => api.policyGraph(projectId as string, role),
    enabled: !!projectId && enabled,
    retry: false,
    staleTime: 15_000,
    // A role change re-keys the query; keep the prior graph (and its role list)
    // on screen through the refetch so the filter and canvas don't flicker.
    placeholderData: keepPreviousData,
  });
}

/** A Save refused because the stored file is no longer the version the
 * buffer started from (409 `{code: "stale"}`), as opposed to the 409 of a file
 * that would break the project's resolution. */
export function isStaleWrite(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const code = (err.detail as { detail?: { code?: unknown } } | null)?.detail
    ?.code;
  return code === "stale";
}

export function useUpsertFile(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      name: string;
      content: string;
      /** The `text_hash` the buffer started from; null: no file then. */
      base?: string | null;
    }) =>
      api.upsertPolicyFile(projectId, input.name, input.content, input.base),
    onError: (err) => {
      // Someone saved the file since: fetch it, so the editor can say so.
      if (isStaleWrite(err)) {
        qc.invalidateQueries({ queryKey: filesKey(projectId) });
      }
    },
    onSuccess: (row) => {
      // Merge the returned row into the cached list (upsert by name) so the
      // tree/tab reflect the new hash without a refetch round-trip.
      qc.setQueryData(
        filesKey(projectId),
        (prev: (typeof row)[] | undefined) => {
          const list = prev ?? [];
          const rest = list.filter((f) => f.name !== row.name);
          return [...rest, row];
        },
      );
      invalidateDerived(qc, projectId);
    },
  });
}

export function useDeleteFile(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.deletePolicyFile(projectId, name),
    onSuccess: (_void, name) => {
      qc.setQueryData(
        filesKey(projectId),
        (prev: { name: string }[] | undefined) =>
          (prev ?? []).filter((f) => f.name !== name),
      );
      invalidateDerived(qc, projectId);
    },
  });
}

/** Puts back a file just deleted, with its stored content, in the project
 * it was deleted from (named here, not bound to the page's: the user may have
 * switched since). Only if no file of that name was created meanwhile
 * (`if_absent`): a 409 stale says one was, and nothing is overwritten. */
export function useRestoreFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { projectId: string; name: string; content: string }) =>
      api.upsertPolicyFile(input.projectId, input.name, input.content, null),
    onSuccess: (_row, { projectId }) => {
      invalidateFiles(qc, projectId);
    },
  });
}

/**
 * Rename (or move — a move is a rename with a new path prefix) one compose
 * file, rewriting the `import:` refs of any file that pointed at the old path
 * so the project keeps composing. Done client-side over upsert/delete since the
 * store has no rename endpoint:
 *
 *   1. write the file under the new name,
 *   2. rewrite each importer to the new path,
 *   3. delete the old file last,
 *
 * so a mid-flight failure leaves the old file intact rather than a dangling
 * import. Not atomic — but resolve/check surface any broken interim state as
 * data. Refuses to clobber an existing name.
 */
export function useRenameFile(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      oldName,
      newName,
    }: {
      oldName: string;
      newName: string;
    }) => {
      // No-op rename: writing then deleting the same name would destroy the
      // file, so bail before any write.
      if (oldName === newName) return { oldName, newName, importers: 0 };
      const files =
        qc.getQueryData<PolicyFileRead[]>(filesKey(projectId)) ?? [];
      const target = files.find((f) => f.name === oldName);
      if (!target) throw new Error(`${oldName} not found`);
      if (files.some((f) => f.name === newName)) {
        throw new Error(`${newName} already exists`);
      }
      const importers = files.filter(
        (f) => f.name !== oldName && referencesImport(f.content, oldName),
      );
      await api.upsertPolicyFile(projectId, newName, target.content);
      for (const imp of importers) {
        await api.upsertPolicyFile(
          projectId,
          imp.name,
          rewriteImportPath(imp.content, oldName, newName),
        );
      }
      await api.deletePolicyFile(projectId, oldName);
      return { oldName, newName, importers: importers.length };
    },
    onSuccess: () => invalidateFiles(qc, projectId),
  });
}

/** Evaluate one tool call against the whole resolved policy. A mutation, not a
 * query: it's fired on demand by the tester's Check button. */
export function useTestPolicy(projectId: string) {
  return useMutation({
    mutationFn: (body: Parameters<typeof api.testPolicy>[1]) =>
      api.testPolicy(projectId, body),
  });
}

/**
 * Debounced live preview: resolve + lint the project with `draft` overlaid,
 * without writing. Keyed on the (already debounced) draft so a new keystroke
 * supersedes an in-flight request; `enabled` lets the caller skip the round
 * trip while the draft doesn't parse client-side. `placeholderData` keeps the
 * previous result on screen during a refetch so lints don't flicker.
 */
export function usePolicyPreview(
  projectId: string | null,
  draft: PolicyFileDraft | null,
  agent: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["policy-preview", projectId, JSON.stringify(draft), agent],
    queryFn: () => api.previewPolicy(projectId as string, draft!, agent),
    enabled: !!projectId && enabled && draft !== null,
    retry: false,
    placeholderData: (prev) => prev,
    staleTime: 5_000,
  });
}

/**
 * Value that lags `value` by `ms`, resetting the timer on every change. Only
 * the debounced value should be a query dependency, so the expensive preview
 * round-trip fires after the user pauses, not per keystroke.
 */
export function useDebouncedValue<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/** Whether the caller may edit policy in the active org — the file write
 * endpoints are `require_project_admin` server-side, so this gates the Save /
 * tree-edit affordances. Mirrors `useCanManageBans`; false while orgs load. */
export function useCanManagePolicy(): boolean {
  const activeOrgId = useActive((s) => s.activeOrgId);
  const orgsQuery = useOrgs();
  const org = orgsQuery.data?.find((o) => o.id === activeOrgId) ?? null;
  return org?.role === "owner" || org?.role === "admin";
}
