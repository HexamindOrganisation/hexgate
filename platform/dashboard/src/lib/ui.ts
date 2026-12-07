/**
 * Small persisted UI-preference store (separate from `active`, which holds the
 * org/project scope): the workspace-sidebar collapsed state, so a collapse
 * survives a reload, the quickstart dialog's open/step/seen state, and the
 * Policies page's pane layout: the inspector's width and the file tree's
 * width and folded state. It also holds, unpersisted, whether that page is in
 * Focus mode.
 *
 * Every storage call is guarded: with storage blocked or full, a preference
 * just doesn't survive the reload, and the click that set it still works.
 */

import { create } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";

/** The Policies inspector pane's width bounds and default, in px. The default
 * is the width the pane had before it could be resized. */
export const INSPECTOR_WIDTH = { min: 320, max: 960, default: 380 } as const;

/** The Policies file tree's width bounds and default, in px. The default is
 * the width the tree had before it could be resized. */
export const TREE_WIDTH = { min: 160, max: 480, default: 240 } as const;

/** The editor column never gets narrower than this to make room for the
 * inspector. */
export const EDITOR_MIN_WIDTH = 320;

function clamp(px: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(px)));
}

/** The widest the inspector may be in a grid `containerWidth` px wide whose
 * file tree takes `treeWidth`: what leaves the editor its floor, within the
 * inspector's own bounds (the minimum wins on a screen too narrow for both). */
export function inspectorMaxFor(containerWidth: number, treeWidth: number) {
  return clamp(
    containerWidth - EDITOR_MIN_WIDTH - treeWidth,
    INSPECTOR_WIDTH.min,
    INSPECTOR_WIDTH.max,
  );
}

/** The widest the file tree may be in a grid `containerWidth` px wide: what
 * leaves the editor its floor with the inspector at its minimum, within the
 * tree's own bounds. The inspector, measured after it, gives way first. */
export function treeMaxFor(containerWidth: number) {
  return clamp(
    containerWidth - EDITOR_MIN_WIDTH - INSPECTOR_WIDTH.min,
    TREE_WIDTH.min,
    TREE_WIDTH.max,
  );
}

/** What a pane's width request stores under `key`: `px` clamped between
 * `min` and `max`, or nothing when that leaves the `shown` width as it is
 * (e.g. ArrowLeft at a capped max), so a wider stored width survives for a
 * wider window. */
function widthPatch<K extends "inspectorWidth" | "treeWidth">(
  key: K,
  px: number,
  min: number,
  max: number,
  shown: number,
): Partial<Record<K, number>> {
  const next = clamp(px, min, max);
  return next === shown ? {} : ({ [key]: next } as Record<K, number>);
}

/** The width the inspector is shown at: the stored width, held under the
 * current max. A narrow window shrinks the pane without touching the stored
 * width, so a wider window gets it back. */
export const selectInspectorWidth = (s: UiState) =>
  Math.min(s.inspectorWidth, s.inspectorMaxWidth);

/** The width the file tree is shown at when open: the stored width, held
 * under the current max, as for the inspector. */
export const selectTreeWidth = (s: UiState) =>
  Math.min(s.treeWidth, s.treeMaxWidth);

/** Whether the sidebar shows icons: the user's own choice, or Focus mode,
 * which folds it without touching that choice. */
export const selectSidebarCollapsed = (s: UiState) =>
  s.sidebarCollapsed || s.focus;

interface UiState {
  /** The user's own choice; shown through `selectSidebarCollapsed`. */
  sidebarCollapsed: boolean;
  /** Flip the user's choice, or, in Focus, end Focus: a flip there would
   * change a flag that only shows once Focus ends. */
  toggleSidebar: () => void;
  /** Whether the Policies page is in Focus mode. Not persisted: Focus ends
   * with the page. */
  focus: boolean;
  setFocus: (focus: boolean) => void;
  toggleFocus: () => void;
  /** Whether the quickstart dialog is showing. Not persisted: a reload never
   * reopens it on its own. */
  quickstartOpen: boolean;
  /** The quickstart step on screen (0-based). Kept across a close, so leaving
   * for a page from a step and reopening resumes there. Not persisted. */
  quickstartStep: number;
  /** Set once the user has closed the quickstart, so Home only offers it
   * unprompted the first time. Persisted. */
  quickstartSeen: boolean;
  /** Open the quickstart, at `step` when given (else where it was left). */
  openQuickstart: (step?: number) => void;
  setQuickstartStep: (step: number) => void;
  /** Close it; `reset` sends the next open back to the first step. */
  closeQuickstart: (opts?: { reset?: boolean }) => void;
  /** The Policies inspector pane's stored width in px. Persisted, per
   * browser. Shown through `selectInspectorWidth`, never directly. */
  inspectorWidth: number;
  /** The widest the inspector may be right now (`inspectorMaxFor` the
   * page's layout). Set by the page as it lays out; not persisted. */
  inspectorMaxWidth: number;
  /** Set the inspector's width, clamped between the minimum and the current
   * max: drag, keys, the page. A request that leaves the shown width as it
   * is stores nothing, so a capped wider width survives. */
  setInspectorWidth: (px: number) => void;
  /** Back to the default width, whatever is stored. */
  resetInspectorWidth: () => void;
  setInspectorMaxWidth: (px: number) => void;
  /** The file tree's stored width in px. Persisted, per browser, and kept
   * while the tree is folded, so unfolding it restores the width. Shown
   * through `selectTreeWidth`, never directly. */
  treeWidth: number;
  /** The widest the tree may be right now (`treeMaxFor` the page's layout).
   * Set by the page as it lays out; not persisted. */
  treeMaxWidth: number;
  /** As `setInspectorWidth`, for the tree. */
  setTreeWidth: (px: number) => void;
  resetTreeWidth: () => void;
  setTreeMaxWidth: (px: number) => void;
  /** Whether the user folded the tree to a rail outside Focus. Persisted. */
  treeCollapsed: boolean;
  setTreeCollapsed: (collapsed: boolean) => void;
}

/** `fn()`, or `fallback` if it throws. */
function guard<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** localStorage with every call guarded: private mode, blocked site data and
 * a full quota throw, and a preference is never worth a broken click. Blocked
 * or full, a preference just won't survive a reload. */
const guardedLocalStorage: StateStorage = {
  getItem: (name) => guard(() => localStorage.getItem(name), null),
  setItem: (name, value) =>
    guard(() => localStorage.setItem(name, value), undefined),
  removeItem: (name) => guard(() => localStorage.removeItem(name), undefined),
};

export const useUi = create<UiState>()(
  persist(
    (set) => ({
      sidebarCollapsed: false,
      toggleSidebar: () =>
        set((s) =>
          s.focus
            ? { focus: false }
            : { sidebarCollapsed: !s.sidebarCollapsed },
        ),
      focus: false,
      setFocus: (focus) => set({ focus }),
      toggleFocus: () => set((s) => ({ focus: !s.focus })),
      quickstartOpen: false,
      quickstartStep: 0,
      quickstartSeen: false,
      openQuickstart: (step) =>
        set((s) => ({
          quickstartOpen: true,
          quickstartStep: step ?? s.quickstartStep,
        })),
      setQuickstartStep: (step) => set({ quickstartStep: step }),
      closeQuickstart: (opts) =>
        set((s) => ({
          quickstartOpen: false,
          quickstartSeen: true,
          quickstartStep: opts?.reset ? 0 : s.quickstartStep,
        })),
      inspectorWidth: INSPECTOR_WIDTH.default,
      inspectorMaxWidth: INSPECTOR_WIDTH.max,
      setInspectorWidth: (px) =>
        set((s) =>
          widthPatch(
            "inspectorWidth",
            px,
            INSPECTOR_WIDTH.min,
            s.inspectorMaxWidth,
            selectInspectorWidth(s),
          ),
        ),
      // Not through setInspectorWidth: its "nothing changes on screen" guard
      // would keep a wide stored width that a reset is meant to drop.
      resetInspectorWidth: () =>
        set({ inspectorWidth: INSPECTOR_WIDTH.default }),
      setInspectorMaxWidth: (px) => set({ inspectorMaxWidth: px }),
      treeWidth: TREE_WIDTH.default,
      treeMaxWidth: TREE_WIDTH.max,
      setTreeWidth: (px) =>
        set((s) =>
          widthPatch(
            "treeWidth",
            px,
            TREE_WIDTH.min,
            s.treeMaxWidth,
            selectTreeWidth(s),
          ),
        ),
      // Not through setTreeWidth, as for the inspector.
      resetTreeWidth: () => set({ treeWidth: TREE_WIDTH.default }),
      setTreeMaxWidth: (px) => set({ treeMaxWidth: px }),
      treeCollapsed: false,
      setTreeCollapsed: (treeCollapsed) => set({ treeCollapsed }),
    }),
    {
      name: "hexgate-ui",
      storage: createJSONStorage(() => guardedLocalStorage),
      partialize: (s) => ({
        sidebarCollapsed: s.sidebarCollapsed,
        quickstartSeen: s.quickstartSeen,
        inspectorWidth: s.inspectorWidth,
        treeWidth: s.treeWidth,
        treeCollapsed: s.treeCollapsed,
      }),
    },
  ),
);
