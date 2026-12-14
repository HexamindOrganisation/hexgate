/**
 * Focus mode on the Policies page: the inspector pane snaps wide so the
 * assistant has room, the file tree folds to a rail (hidden on a laptop) and
 * the sidebar shows icons. The editor stays visible.
 *
 * The snapped width is derived, never stored: the pane's own width (the one
 * the user dragged to, kept per browser) is untouched, so leaving Focus by
 * any path puts it back. Dragging the pane during Focus resizes it within
 * Focus: a drag wider than the snapped width is stored, a narrower one stops
 * there.
 */

import { useEffect, useSyncExternalStore } from "react";

import { isEditableTarget, isModKey } from "@/lib/hotkeys";
import { useUi } from "@/lib/ui";

/** Below this viewport width the screen is a laptop's. */
export const LAPTOP_PX = 1440;
/** The tree's rail: in Focus on a screen wider than a laptop's, and when the
 * user folds the tree outside Focus. */
export const RAIL_PX = 40;
/** The focused pane's width, and on a laptop. */
const FOCUS_PX = 780;
const FOCUS_LAPTOP_PX = 720;

/** The file tree's column: in Focus a rail, or nothing on a laptop;
 * outside it a rail when the user folded the tree, else its `width`. */
export function treeColumn(
  focus: boolean,
  laptop: boolean,
  collapsed: boolean,
  width: number,
): number {
  if (focus) return laptop ? 0 : RAIL_PX;
  return collapsed ? RAIL_PX : width;
}

/** Focus's snap: 780 px, 720 on a laptop, never past the widest the pane
 * may be right now (which leaves the editor its floor). */
export function focusSnap(laptop: boolean, max: number): number {
  return Math.min(laptop ? FOCUS_LAPTOP_PX : FOCUS_PX, max);
}

/** The focused pane's width: the snap, or the pane's own width if that is
 * wider, since Focus only ever widens. */
export function focusWidth(
  laptop: boolean,
  stored: number,
  max: number,
): number {
  return Math.max(Math.min(stored, max), focusSnap(laptop, max));
}

/** What a drag to `px` during Focus stores. Past the snapped width it is the
 * drag; at or under it the pane stops at the snap, and the stored width
 * comes down to the snap at most (a narrower stored width is left alone). */
export function focusDragWidth(
  px: number,
  stored: number,
  laptop: boolean,
  max: number,
): number {
  const snap = focusSnap(laptop, max);
  return px > snap ? px : Math.min(stored, snap);
}

function subscribeResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/** Whether the window is a laptop's, kept up to date as it resizes. */
export function useLaptop(): boolean {
  return useSyncExternalStore(
    subscribeResize,
    () => window.innerWidth < LAPTOP_PX,
  );
}

/** Whether Esc is free to end Focus: nothing else used it, it was not
 * pressed while typing (the chat box, an input, the editor, whose search and
 * autocomplete close on Esc) or to dismiss an IME candidate, and no dialog or
 * menu is open to take it. */
function escIsFree(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || isEditableTarget(e.target)) return false;
  // Safari reports the Esc that ends an IME composition as keyCode 229.
  if (e.isComposing || e.keyCode === 229) return false;
  return !document.querySelector(
    '[role="dialog"], [role="alertdialog"], [role="menu"]',
  );
}

/** Focus's keys, and its end with the page: ⌘. (Ctrl+. elsewhere) toggles
 * it, Esc ends it, and leaving the page or its project ends it, since the
 * sidebar it folds is global. */
export function useFocusShortcuts(projectId: string | null) {
  const setFocus = useUi((s) => s.setFocus);
  const toggleFocus = useUi((s) => s.toggleFocus);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        isModKey(e, ".", { allowShift: true }) &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault();
        toggleFocus();
      } else if (e.key === "Escape" && useUi.getState().focus && escIsFree(e))
        setFocus(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setFocus, toggleFocus]);

  useEffect(() => () => setFocus(false), [projectId, setFocus]);
}
