/**
 * Policy files deleted from the Policies tree that can still be put back, kept
 * outside the page: leaving Policies hides their toasts, and coming back to the
 * project shows them again, Undo still working, the draft included (the page's
 * own state is gone by then). Closing a toast, or Undo, forgets its file. In
 * memory only: a reload or a logout forgets them all.
 */
import { useMemo } from "react";
import { create } from "zustand";

export interface PendingDelete {
  /** The toast's id too. */
  id: string;
  projectId: string;
  name: string;
  /** The file's stored content, to create it again from. */
  stored: string;
  /** Its unsaved draft when it was deleted, if any, to put back over it,
   * with the stored `text_hash` it was written against: a draft already
   * behind the stored file stays flagged once back. */
  draft?: { text: string; base: string | null };
  /** Whether its tab was open, and whether it was the file shown. */
  wasOpen: boolean;
  wasActive: boolean;
}

const usePending = create<PendingDelete[]>(() => []);

let next = 0;

/** Keeps a delete that can be undone, under a new id (an `id` already in
 * `entry` is replaced); returns it. */
export function addPendingDelete(
  entry: Omit<PendingDelete, "id">,
): PendingDelete {
  next += 1;
  const pending = { ...entry, id: `pending-delete-${next}` };
  usePending.setState((all) => [...all, pending], true);
  return pending;
}

/** Forgets one: closed, or undone. */
export function forgetPendingDelete(id: string): void {
  usePending.setState((all) => all.filter((p) => p.id !== id), true);
}

/** The deletes `projectId` can still undo, oldest first. */
export function usePendingDeletes(projectId: string | null): PendingDelete[] {
  const all = usePending();
  return useMemo(
    () => all.filter((p) => p.projectId === projectId),
    [all, projectId],
  );
}

/** Forgets every one: on logout, for the next user. */
export function clearPendingDeletes(): void {
  usePending.setState([], true);
}
