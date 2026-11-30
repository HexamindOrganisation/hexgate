/**
 * The Policies page's three columns: file tree, editor, and the inspector at
 * the width kept in the UI store, with a drag handle on its left edge.
 *
 * Only this component reads the width, so a drag re-renders the grid, not
 * the page: the panes arrive as elements the page built, and React skips
 * them when only the width changed. It also measures the grid and reports
 * the inspector's max to the store, so the editor keeps its floor however
 * the width is set.
 */

import { useEffect, useRef, type ReactNode } from "react";

import {
  INSPECTOR_WIDTH,
  inspectorMaxFor,
  selectInspectorWidth,
  useUi,
} from "@/lib/ui";
import { InspectorResizeHandle } from "./InspectorResizeHandle";

const TREE_WIDTH = 240;

interface Props {
  tree: ReactNode;
  editor: ReactNode;
  inspector: ReactNode;
}

export function PolicyPanes({ tree, editor, inspector }: Props) {
  const width = useUi(selectInspectorWidth);
  const max = useUi((s) => s.inspectorMaxWidth);
  const setWidth = useUi((s) => s.setInspectorWidth);
  const setMax = useUi((s) => s.setInspectorMaxWidth);
  const reset = useUi((s) => s.resetInspectorWidth);
  const grid = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = grid.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setMax(inspectorMaxFor(el.clientWidth, TREE_WIDTH));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [setMax]);

  return (
    <div
      ref={grid}
      className="flex-1 grid overflow-hidden"
      style={{
        gridTemplateColumns: `${TREE_WIDTH}px minmax(0,1fr) ${width}px`,
      }}
    >
      <div className="overflow-hidden border-r border-border bg-editor">
        {tree}
      </div>
      <div className="flex flex-col overflow-hidden bg-editor">{editor}</div>
      <div className="relative overflow-hidden border-l border-border bg-editor">
        <InspectorResizeHandle
          width={width}
          min={INSPECTOR_WIDTH.min}
          max={max}
          onResize={setWidth}
          onReset={reset}
        />
        {inspector}
      </div>
    </div>
  );
}
