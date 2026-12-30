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
 * `hideInspector` drops the inspector's column and handle (a blank project, before
 * the first message to the assistant).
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
import {
  onComposerLanded,
  prefersReducedMotion,
} from "@/lib/first_prompt_handoff";
import { afterLayout } from "@/lib/next_frame";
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
  hideInspector?: boolean;
  /** The reverse of the reveal: the inspector widens over the editor, its
   * left edge sliding back to the tree's border, where the big chat will
   * be; `onInspectorExpanded` then says it is there, for the page to hide
   * it and show the big chat in its place. */
  expandInspector?: boolean;
  /** What the panes show, the project: when it changes, the inspector takes
   * its new state at once. A project switch replaces the page; the reveal
   * would tell of a first file arriving where there was none. */
  scope?: string | null;
  onInspectorExpanded?: () => void;
}

export function PolicyPanes({
  tree: treePane,
  editor,
  inspector,
  hideInspector = false,
  expandInspector = false,
  scope = null,
  onInspectorExpanded,
}: Props) {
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

  // The inspector enters when it shows after being hidden (a blank project's
  // first file): it starts as wide as everything right of the tree, where the
  // big chat was, and narrows to its width, its left edge sliding over from
  // the tree's border and uncovering the editor. The chat in it starts where
  // the big chat left it and eases on to its end (AssistantPane) as the
  // column narrows and reflows it. Only that reveal
  // animates: a drag or a window resize must follow the pointer at once.
  const [reveal, setReveal] = useState<"start" | "moving" | null>(null);
  const [wasScope, setWasScope] = useState(scope);
  const switched = wasScope !== scope;
  if (switched) {
    setWasScope(scope);
    setReveal(null);
  }
  const [wasHidden, setWasHidden] = useState(hideInspector);
  if (wasHidden !== hideInspector) {
    setWasHidden(hideInspector);
    if (!hideInspector && !switched) setReveal("start");
  }
  useEffect(() => {
    // The full-width start must be laid out before it moves, and the panel's
    // composer, when it flies down from the centred prompt (a first file made
    // by hand), must have landed: down first, then over.
    // Waiting is asked once laid out, when the panel's composer, mounted
    // with it or just after, has taken off.
    if (reveal === "start") {
      let cancelWait = () => {};
      const cancelLayout = afterLayout(() => {
        cancelWait = onComposerLanded(() => setReveal("moving"));
      });
      return () => {
        cancelLayout();
        cancelWait();
      };
    }
    if (reveal === "moving") {
      const done = window.setTimeout(() => setReveal(null), REVEAL_MS + 50);
      return () => window.clearTimeout(done);
    }
  }, [reveal]);

  // The way back (the project blank again), the reveal in reverse: the
  // inspector widens from its width to everything right of the tree,
  // covering the editor, its tab bar riding along; there, the bar (which
  // the big chat has not) slides up out of sight, and the page swaps the
  // inspector for the big chat. Laid out at its width in pixels first, so
  // the transition has two ends to run between.
  const [leave, setLeave] = useState<"start" | "moving" | "folding" | null>(
    null,
  );
  const [wasExpanding, setWasExpanding] = useState(expandInspector);
  if (wasExpanding !== expandInspector) {
    setWasExpanding(expandInspector);
    setLeave(expandInspector ? "start" : null);
  }
  const expanded = useRef(onInspectorExpanded);
  useEffect(() => {
    expanded.current = onInspectorExpanded;
  }, [onInspectorExpanded]);
  // With nothing to widen over (unmeasured, or the editor already gone), or
  // reduced motion, it is there at once.
  const canWiden =
    gridWidth !== null && gridWidth - tree > width && !prefersReducedMotion();
  useEffect(() => {
    if (leave === "start") {
      if (!canWiden) {
        expanded.current?.();
        return;
      }
      return afterLayout(() => setLeave("moving"));
    }
    if (leave === "moving") {
      const there = window.setTimeout(
        () => setLeave("folding"),
        REVEAL_MS + 50,
      );
      return () => window.clearTimeout(there);
    }
    if (leave === "folding") {
      const done = window.setTimeout(() => expanded.current?.(), FOLD_MS + 30);
      return () => window.clearTimeout(done);
    }
  }, [leave, canWiden]);

  // Focus on or off, or the tree folded or unfolded: the columns ease to
  // their new widths (the tree to or from its rail, the inspector to or from
  // its snap), with the sidebar, which AppShell eases over the same 200 ms
  // in Focus. Only these toggles: a drag or a window resize follows at once.
  // Easing from the render that changes the columns (the transition must be
  // on before they move); each toggle restarts the wait, so one quick after
  // another still eases.
  const [was, setWas] = useState({ focus, collapsed });
  const [easeTurn, setEaseTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(0);
  // Whether the tree was open before this toggle: it fades only when it
  // opens or closes, not when it stays a rail (folded, then into Focus).
  const [treeWasOpen, setTreeWasOpen] = useState(treeOpen);
  if (was.focus !== focus || was.collapsed !== collapsed) {
    setWas({ focus, collapsed });
    setTreeWasOpen(!was.focus && !was.collapsed);
    setEaseTurn((n) => n + 1);
  }
  const easing = easeTurn !== settledTurn;
  const treeFading = easing && treeWasOpen !== treeOpen;
  useEffect(() => {
    if (!easing) return;
    const done = window.setTimeout(
      () => setSettledTurn(easeTurn),
      EASE_MS + 50,
    );
    return () => window.clearTimeout(done);
  }, [easing, easeTurn]);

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

  /** The grid's columns: the inspector at 0 while hidden; through its reveal,
   * from everything right of the tree down to its width, in pixels on both
   * ends so the transition can run between them. */
  function columns(): string {
    if (hideInspector) return `${tree}px minmax(0,1fr) 0px`;
    // Unmeasured (no ResizeObserver), there is no room to start from.
    const room = gridWidth === null ? 0 : gridWidth - tree;
    if (reveal && room > width) {
      return reveal === "start"
        ? `${tree}px 0px ${room}px`
        : `${tree}px ${room - width}px ${width}px`;
    }
    if (leave && room > width) {
      return leave === "start"
        ? `${tree}px ${room - width}px ${width}px`
        : `${tree}px 0px ${room}px`;
    }
    return `${tree}px minmax(0,1fr) ${width}px`;
  }

  return (
    <div
      ref={grid}
      className={cn(
        "flex-1 grid overflow-hidden",
        reveal === "moving" || leave === "moving"
          ? "transition-[grid-template-columns] duration-[600ms] ease-[cubic-bezier(0.65,0,0.35,1)] motion-reduce:transition-none"
          : // As the sidebar eases (AppShell), on the same curve.
            easing &&
              "transition-[grid-template-columns] duration-200 motion-reduce:transition-none",
      )}
      style={{ gridTemplateColumns: columns() }}
    >
      <div
        className={cn(
          "relative overflow-hidden bg-editor",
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
            className={cn(
              "mx-auto mt-2 flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
              // Fading in as the tree fades out over it, in the ease.
              treeFading && "pg-fade-in",
            )}
          >
            <FolderTree className="size-4" />
          </button>
        )}
        {/* Hidden, not unmounted, so the tree's open folders survive.
            Through the ease it stays, laid at its own width over the
            rail: the column narrows over it as it fades out, or widens to
            uncover it as it fades in; hidden once the column is a rail. */}
        <div
          ref={treeRef}
          hidden={!treeOpen && !treeFading}
          inert={!treeOpen}
          style={treeFading ? { width: treeShown } : undefined}
          className={cn(
            "h-full",
            treeFading &&
              "absolute inset-y-0 left-0 transition-opacity duration-200 motion-reduce:transition-none",
            treeFading && (treeOpen ? "pg-fade-in" : "opacity-0"),
          )}
        >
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
      <div
        className={cn(
          "relative overflow-hidden bg-editor",
          !hideInspector && "border-l border-border",
          // Against the tree before it moves, its border lies on the tree's
          // rather than beside it, which would read as one line twice as
          // thick; moving, it comes out of the tree's.
          // Widened back to the tree, likewise.
          (reveal === "start" || (leave && leave !== "start")) && "-ml-px",
        )}
      >
        {!hideInspector && (
          <>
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
            <div
              className={cn(
                "h-full",
                reveal && "inspector-entering",
                leave === "folding" && "inspector-leaving",
              )}
            >
              {inspector}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** How long the inspector's reveal takes; matches `duration-[600ms]` above
 * and `.inspector-entering` in index.css. */
const REVEAL_MS = 600;

/** How long a Focus or tree toggle eases the columns; matches `duration-200`
 * above and the sidebar's width transition in AppShell. */
const EASE_MS = 200;

/** How long the tab bar takes to slide up once the inspector has widened
 * back; matches `.inspector-leaving` in index.css. */
const FOLD_MS = 300;
