/**
 * A drag handle on one edge of a pane. It holds no width of its own: the
 * caller passes the width and bounds in and gets each wanted width back
 * through `onResize` (a double-click through `onReset`), so the caller can
 * also set the width without a drag.
 *
 * Moving the handle away from the pane widens it: on a LEFT edge a drag to
 * the left and ArrowLeft grow the width, on a RIGHT edge a drag to the right
 * and ArrowRight do.
 *
 * It always sits along its container's left edge: inside the pane for a left
 * edge, inside the pane's right-hand neighbour for a right edge. A pane's
 * scrollbar is on its right, so the handle never covers one.
 */

import { cn } from "@/lib/utils";

/** px per arrow-key press; Shift moves four steps at once. */
const KEY_STEP = 16;

interface Props {
  /** The edge of the pane it resizes; mounted per the note above. */
  edge: "left" | "right";
  /** Names the pane for a screen reader, as "Resize <label>". */
  label: string;
  width: number;
  min: number;
  max: number;
  /** Double-click: back to the default width. */
  onReset: () => void;
  /** Receives the wanted width; the caller clamps it to the bounds. */
  onResize: (px: number) => void;
}

export function PaneResizeHandle({
  edge,
  label,
  width,
  min,
  max,
  onResize,
  onReset,
}: Props) {
  // +1 when a move to the right widens the pane.
  const outward = edge === "right" ? 1 : -1;

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    // Each move is measured from the drag's start, not accumulated.
    const startX = e.clientX;
    const startWidth = width;
    const listening = new AbortController();
    const end = () => {
      listening.abort();
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
    };
    const opts = { signal: listening.signal };
    window.addEventListener(
      "pointermove",
      (ev) => onResize(startWidth + outward * (ev.clientX - startX)),
      opts,
    );
    window.addEventListener("pointerup", end, opts);
    window.addEventListener("pointercancel", end, opts);
    // Keep the resize cursor and stop text selection while the pointer is
    // over the editor or the pane rather than the thin handle.
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    const next: Record<string, number> = {
      ArrowLeft: width - outward * step,
      ArrowRight: width + outward * step,
      Home: min,
      End: max,
    };
    if (!(e.key in next)) return;
    e.preventDefault();
    onResize(next[e.key]);
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${label}`}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onReset}
      className={cn(
        // A 6px hit area along the container's left edge (inside it: the
        // columns clip overflow); the line it shows on hover or focus sits
        // just beside the border between the columns. z-20 keeps it above
        // the Grid view's sticky z-10 header cells.
        // touch-none: a touch or pen drag resizes instead of panning.
        "absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize touch-none",
        "after:absolute after:inset-y-0 after:left-0 after:w-0.5 after:transition-colors",
        "hover:after:bg-primary/50 focus-visible:outline-none focus-visible:after:bg-primary",
      )}
    />
  );
}
