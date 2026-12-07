/**
 * Small persisted UI-preference store (separate from `active`, which holds the
 * org/project scope): the workspace-sidebar collapsed state, so a collapse
 * survives a reload, the quickstart dialog's open/step/seen state, and the
 * Policies inspector pane's width. It also holds, unpersisted, whether that
 * page is in Focus mode.
 */

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/** The Policies inspector pane's width bounds and default, in px. The default
 * is the width the pane had before it could be resized. */
export const INSPECTOR_WIDTH = { min: 320, max: 960, default: 380 } as const;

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

/** The width the inspector is shown at: the stored width, held under the
 * current max. A narrow window shrinks the pane without touching the stored
 * width, so a wider window gets it back. */
export const selectInspectorWidth = (s: UiState) =>
  Math.min(s.inspectorWidth, s.inspectorMaxWidth);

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
}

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
        set((s) => {
          const next = clamp(px, INSPECTOR_WIDTH.min, s.inspectorMaxWidth);
          // Nothing changes on screen (e.g. ArrowLeft at a capped max): keep
          // a wider stored width for a wider window rather than overwriting
          // it with the cap.
          return next === selectInspectorWidth(s)
            ? {}
            : { inspectorWidth: next };
        }),
      // Not through setInspectorWidth: its "nothing changes on screen" guard
      // would keep a wide stored width that a reset is meant to drop.
      resetInspectorWidth: () =>
        set({ inspectorWidth: INSPECTOR_WIDTH.default }),
      setInspectorMaxWidth: (px) => set({ inspectorMaxWidth: px }),
    }),
    {
      name: "hexgate-ui",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({
        sidebarCollapsed: s.sidebarCollapsed,
        quickstartSeen: s.quickstartSeen,
        inspectorWidth: s.inspectorWidth,
      }),
    },
  ),
);
