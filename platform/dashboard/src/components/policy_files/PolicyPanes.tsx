/**
 * The Policies page's three columns: the file tree and the inspector at the
 * widths kept in the UI store, each with a drag handle on its inner edge, and
 * the editor between them. The tree folds to a rail and back.
 *
 * Only this component reads the widths, so a drag re-renders the grid, not
 * the page: the panes arrive as elements the page built, and React skips
 * them when only a width changed. It also measures the grid and reports
 * both panes' max to the store, so the editor keeps its floor however the
 * widths are set.
 *
 * In Focus the inspector shows at least the snapped width, never writing it
 * to the store, the tree folds to a rail or away, and a drag resizes the
 * pane within Focus.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FolderTree } from "lucide-react";

import {
  focusDragWidth,
  focusSnap,
  focusWidth,
  RAIL_PX,
  treeColumn,
  useLaptop,
} from "@/lib/focus_mode";
import { cn } from "@/lib/utils";

import {
  INSPECTOR_WIDTH,
  inspectorMaxFor,
  selectInspectorWidth,
  selectTreeWidth,
  TREE_WIDTH,
  treeMaxFor,
  useUi,
} from "@/lib/ui";
import { PaneResizeHandle } from "./PaneResizeHandle";

/** Keeps keyboard focus on the toggle a fold or unfold leaves on screen:
 * the rail once the header's hide button folds the tree, and the hide button
 * (marked `data-tree-toggle`) once the rail opens it. Only a click moves it:
 * a fold restored from storage is already in the first render, and entering
 * or leaving Focus by its own keys is not a tree toggle. */
function useTreeToggleFocus(collapsed: boolean, treeOpen: boolean) {
  const rail = useRef<HTMLButtonElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const wasCollapsed = useRef(collapsed);
  const openedFromRail = useRef(false);

  useEffect(() => {
    if (collapsed && !wasCollapsed.current) rail.current?.focus();
    wasCollapsed.current = collapsed;
  }, [collapsed]);

  useEffect(() => {
    if (!treeOpen || !openedFromRail.current) return;
    openedFromRail.current = false;
    tree.current?.querySelector<HTMLElement>("[data-tree-toggle]")?.focus();
  }, [treeOpen]);

  const railClicked = () => {
    openedFromRail.current = true;
  };
  return { rail, tree, railClicked };
}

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
  const treeShown = useUi(selectTreeWidth);
  const treeMax = useUi((s) => s.treeMaxWidth);
  const setTreeWidth = useUi((s) => s.setTreeWidth);
  const setTreeMax = useUi((s) => s.setTreeMaxWidth);
  const resetTree = useUi((s) => s.resetTreeWidth);
  const collapsed = useUi((s) => s.treeCollapsed);
  const setCollapsed = useUi((s) => s.setTreeCollapsed);
  const laptop = useLaptop();
  const tree = treeColumn(focus, laptop, collapsed, treeShown);
  const treeOpen = !focus && !collapsed;
  const {
    rail: railRef,
    tree: treeRef,
    railClicked,
  } = useTreeToggleFocus(collapsed, treeOpen);
  const width = focus ? focusWidth(laptop, stored, max) : stored;
  const grid = useRef<HTMLDivElement>(null);
  // null until measured (or with no ResizeObserver): the maxes stay as set.
  const [gridWidth, setGridWidth] = useState<number | null>(null);

  // One observer for the page's life: a tree drag changes `tree` on every
  // move, and the maxes below follow it without re-observing.
  useEffect(() => {
    const el = grid.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setGridWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (gridWidth !== null) setTreeMax(treeMaxFor(gridWidth));
  }, [gridWidth, setTreeMax]);

  useEffect(() => {
    if (gridWidth !== null) setMax(inspectorMaxFor(gridWidth, tree));
  }, [gridWidth, tree, setMax]);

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
            ref={railRef}
            onClick={() => {
              railClicked();
              setFocus(false);
              setCollapsed(false);
            }}
            title={focus ? "Show the files (leaves Focus)" : "Show the files"}
            aria-label="Show the files"
            className="mx-auto mt-2 flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <FolderTree className="size-4" />
          </button>
        )}
        {/* Hidden, not unmounted, so the tree's open folders survive. */}
        <div ref={treeRef} hidden={!treeOpen} className="h-full">
          {treePane}
        </div>
      </div>
      <div className="relative flex flex-col overflow-hidden bg-editor">
        {/* The tree's handle is on the editor's side of the border, clear of
            the tree's scrollbar. */}
        {treeOpen && (
          <PaneResizeHandle
            edge="right"
            label="files"
            width={treeShown}
            min={TREE_WIDTH.min}
            max={treeMax}
            onResize={setTreeWidth}
            onReset={resetTree}
          />
        )}
        {editor}
      </div>
      <div className="relative overflow-hidden border-l border-border bg-editor">
        <PaneResizeHandle
          edge="left"
          label="inspector"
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
