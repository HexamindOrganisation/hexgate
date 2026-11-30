/**
 * The Policies page's three columns: file tree, editor, and the inspector at
 * the width kept in the UI store, with a drag handle on its left edge.
 *
 * Only this component reads the width, so a drag re-renders the grid, not
 * the page: the panes arrive as elements the page built, and React skips
 * them when only the width changed. It also measures the grid and reports
 * the inspector's max to the store, so the editor keeps its floor however
 * the width is set.
 *
 * In Focus the inspector shows at least the snapped width, never writing it
 * to the store, the tree folds to a rail or away, and a drag resizes the
 * pane within Focus.
 */

import { useEffect, useRef, type ReactNode } from "react";
import { FolderTree } from "lucide-react";

import {
  focusDragWidth,
  focusSnap,
  focusWidth,
  RAIL_PX,
  treeWidth,
  useLaptop,
} from "@/lib/focus_mode";
import { cn } from "@/lib/utils";

import {
  INSPECTOR_WIDTH,
  inspectorMaxFor,
  selectInspectorWidth,
  useUi,
} from "@/lib/ui";
import { InspectorResizeHandle } from "./InspectorResizeHandle";

interface Props {
  tree: ReactNode;
  editor: ReactNode;
  inspector: ReactNode;
}

export function PolicyPanes({ tree: treePane, editor, inspector }: Props) {
  const stored = useUi(selectInspectorWidth);
  const max = useUi((s) => s.inspectorMaxWidth);
  const setWidth = useUi((s) => s.setInspectorWidth);
  const setMax = useUi((s) => s.setInspectorMaxWidth);
  const reset = useUi((s) => s.resetInspectorWidth);
  const focus = useUi((s) => s.focus);
  const setFocus = useUi((s) => s.setFocus);
  const laptop = useLaptop();
  const tree = treeWidth(focus, laptop);
  const width = focus ? focusWidth(laptop, stored, max) : stored;
  const grid = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = grid.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setMax(inspectorMaxFor(el.clientWidth, tree));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [setMax, tree]);

  return (
    <div
      ref={grid}
      className="flex-1 grid overflow-hidden"
      style={{
        gridTemplateColumns: `${tree}px minmax(0,1fr) ${width}px`,
      }}
    >
      <div
        className={cn(
          "overflow-hidden bg-editor",
          tree > 0 && "border-r border-border",
        )}
      >
        {tree === RAIL_PX && (
          <button
            onClick={() => setFocus(false)}
            title="Show the files (leaves Focus)"
            aria-label="Show the files"
            className="mx-auto mt-2 flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <FolderTree className="size-4" />
          </button>
        )}
        {/* Hidden, not unmounted, so the tree's open folders survive. */}
        <div hidden={focus} className="h-full">
          {treePane}
        </div>
      </div>
      <div className="flex flex-col overflow-hidden bg-editor">{editor}</div>
      <div className="relative overflow-hidden border-l border-border bg-editor">
        <InspectorResizeHandle
          width={width}
          // In Focus the pane stops at the snap, so that is its minimum.
          min={focus ? focusSnap(laptop, max) : INSPECTOR_WIDTH.min}
          max={max}
          onResize={(px) => {
            // The store is read live: the handle keeps the callback from the
            // drag's start.
            const s = useUi.getState();
            if (!s.focus) return setWidth(px);
            setWidth(
              focusDragWidth(
                px,
                selectInspectorWidth(s),
                laptop,
                s.inspectorMaxWidth,
              ),
            );
          }}
          onReset={reset}
        />
        {inspector}
      </div>
    </div>
  );
}
