/**
 * PolicyPanes tests — the grid measures itself and keeps the editor its
 * floor: a stored width too wide for the window is shown narrower, and the
 * stored width is left as it was. The tree resizes from its right edge and
 * folds to a rail, keeping its width for when it unfolds.
 */

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { composerLanded, composerTakingOff } from "@/lib/first_prompt_handoff";
import { EDITOR_MIN_WIDTH, INSPECTOR_WIDTH, TREE_WIDTH, useUi } from "@/lib/ui";
import { PolicyPanes } from "./PolicyPanes";

/** A fake ResizeObserver over a grid `width` px wide; the returned function
 * changes the width and reports the resize, as a browser window resize does. */
function layoutAt(width: number) {
  let current = width;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    () => current,
  );
  const callbacks: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    },
  );
  return (next: number) => {
    current = next;
    act(() => callbacks.forEach((cb) => cb()));
  };
}

function renderPanes() {
  render(
    <PolicyPanes tree={<p>tree</p>} editor={<p>editor</p>} inspector={null} />,
  );
  return screen.getByRole("separator", { name: "Resize inspector" });
}

const treeHandle = () =>
  screen.queryByRole("separator", { name: "Resize files" });

function drag(handle: HTMLElement, fromX: number, toX: number) {
  fireEvent.pointerDown(handle, { button: 0, clientX: fromX });
  fireEvent.pointerMove(window, { clientX: toX });
  fireEvent.pointerUp(window);
}

const inspectorColumn = () =>
  screen
    .getByText("tree")
    .closest<HTMLElement>("[style*='grid-template-columns']")!.style
    .gridTemplateColumns;

describe("PolicyPanes", () => {
  beforeEach(() => {
    useUi.setState({
      inspectorWidth: INSPECTOR_WIDTH.default,
      inspectorMaxWidth: INSPECTOR_WIDTH.max,
      treeWidth: TREE_WIDTH.default,
      treeMaxWidth: TREE_WIDTH.max,
      treeCollapsed: false,
      focus: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("drops the inspector's column and handle when told to hide it", () => {
    render(
      <PolicyPanes
        tree={<p>tree</p>}
        editor={<p>editor</p>}
        inspector={<p>inspector</p>}
        hideInspector
      />,
    );
    expect(screen.queryByText("inspector")).toBeNull();
    expect(
      screen.queryByRole("separator", { name: "Resize inspector" }),
    ).toBeNull();
    // The tree keeps its own handle.
    expect(treeHandle()).not.toBeNull();
    // Kept at 0px, so showing it is a width the transition can animate.
    expect(inspectorColumn().split(" ").at(-1)).toBe("0px");
  });

  describe("revealing the inspector", () => {
    const panes = (hideInspector: boolean) => (
      <PolicyPanes
        tree={<p>tree</p>}
        editor={<p>editor</p>}
        inspector={<p>inspector</p>}
        hideInspector={hideInspector}
      />
    );
    const gridOf = () =>
      screen
        .getByText("tree")
        .closest<HTMLElement>("[style*='grid-template-columns']")!;

    afterEach(() => vi.useRealTimers());

    const contentOf = () => screen.getByText("inspector").parentElement!;

    it("starts as wide as the big chat and narrows to its width", () => {
      vi.useFakeTimers();
      layoutAt(1400);
      const { rerender } = render(panes(true));
      const [tree] = inspectorColumn().split(" ");
      const room = 1400 - parseInt(tree, 10);
      rerender(panes(false));
      // Where the big chat was: everything right of the tree, the editor at 0.
      expect(inspectorColumn()).toBe(`${tree} 0px ${room}px`);
      expect(gridOf().className).not.toContain("transition-");
      // The tab bar the big chat had not unfolds as it narrows.
      expect(contentOf().className).toContain("inspector-entering");
      // Against the tree, its border lies on the tree's, not beside it.
      const column = () => contentOf().parentElement!.className;
      expect(column()).toContain("-ml-px");
      // Laid out, it narrows to its width, the editor taking the rest.
      act(() => vi.advanceTimersByTime(50));
      const width = INSPECTOR_WIDTH.default;
      expect(inspectorColumn()).toBe(`${tree} ${room - width}px ${width}px`);
      // Moving, its border comes out of the tree's.
      expect(column()).not.toContain("-ml-px");
      expect(gridOf().className).toContain(
        "transition-[grid-template-columns]",
      );
      // Once there, a resize follows the pointer again: no transition.
      act(() => vi.advanceTimersByTime(700));
      expect(inspectorColumn()).toBe(`${tree} minmax(0,1fr) ${width}px`);
      expect(gridOf().className).not.toContain("transition-");
      expect(contentOf().className).not.toContain("inspector-entering");
    });

    it("narrows only once the panel's composer has landed", () => {
      vi.useFakeTimers();
      layoutAt(1400);
      const { rerender } = render(panes(true));
      const [tree] = inspectorColumn().split(" ");
      const room = 1400 - parseInt(tree, 10);
      // The panel's composer flies down from the centred prompt.
      composerTakingOff();
      rerender(panes(false));
      act(() => vi.advanceTimersByTime(200));
      expect(inspectorColumn()).toBe(`${tree} 0px ${room}px`);
      act(() => composerLanded());
      expect(inspectorColumn()).toBe(
        `${tree} ${room - INSPECTOR_WIDTH.default}px ${INSPECTOR_WIDTH.default}px`,
      );
    });

    it("shows at once, with no entrance, on another project", () => {
      // A blank project, then one with files: a switch, not a first file.
      layoutAt(1400);
      const scoped = (scope: string, hideInspector: boolean) => (
        <PolicyPanes
          tree={<p>tree</p>}
          editor={<p>editor</p>}
          inspector={<p>inspector</p>}
          hideInspector={hideInspector}
          scope={scope}
        />
      );
      const { rerender } = render(scoped("p1", true));
      rerender(scoped("p2", false));
      const [tree] = inspectorColumn().split(" ");
      expect(inspectorColumn()).toBe(
        `${tree} minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(contentOf().className).not.toContain("inspector-entering");
      expect(gridOf().className).not.toContain("transition-");
    });

    it("drops back to 0px, with no entrance, when hidden again", () => {
      layoutAt(1400);
      const { rerender } = render(panes(false));
      rerender(panes(true));
      expect(inspectorColumn().split(" ").at(-1)).toBe("0px");
      expect(gridOf().className).not.toContain("transition-");
      expect(screen.queryByText("inspector")).toBeNull();
    });

    describe("widening it back over the editor", () => {
      const expanding = (expand: boolean, onExpanded: () => void) => (
        <PolicyPanes
          tree={<p>tree</p>}
          editor={<p>editor</p>}
          inspector={<p>inspector</p>}
          expandInspector={expand}
          onInspectorExpanded={onExpanded}
        />
      );

      it("widens from its width to the tree's border, then says it is there", () => {
        vi.useFakeTimers();
        layoutAt(1400);
        const onExpanded = vi.fn();
        const { rerender } = render(expanding(false, onExpanded));
        const [tree] = inspectorColumn().split(" ");
        const room = 1400 - parseInt(tree, 10);
        const width = INSPECTOR_WIDTH.default;
        rerender(expanding(true, onExpanded));
        // Its width, in pixels, for the transition to start from.
        expect(inspectorColumn()).toBe(`${tree} ${room - width}px ${width}px`);
        expect(gridOf().className).not.toContain("transition-");
        // Laid out, it widens over the editor, back to the tree's border.
        act(() => vi.advanceTimersByTime(50));
        expect(inspectorColumn()).toBe(`${tree} 0px ${room}px`);
        expect(gridOf().className).toContain(
          "transition-[grid-template-columns]",
        );
        expect(contentOf().parentElement!.className).toContain("-ml-px");
        // Its tab bar rides along, whole, while it widens.
        expect(contentOf().className).not.toContain("inspector-leaving");
        // There, the bar (which the big chat has not) slides up out of sight.
        act(() => vi.advanceTimersByTime(700));
        expect(inspectorColumn()).toBe(`${tree} 0px ${room}px`);
        expect(contentOf().className).toContain("inspector-leaving");
        expect(onExpanded).not.toHaveBeenCalled();
        // Then the page takes over.
        act(() => vi.advanceTimersByTime(350));
        expect(onExpanded).toHaveBeenCalledTimes(1);
      });

      it("says it is there at once with nothing to widen over", () => {
        // Unmeasured: no room known to widen across.
        const onExpanded = vi.fn();
        const { rerender } = render(expanding(false, onExpanded));
        rerender(expanding(true, onExpanded));
        expect(onExpanded).toHaveBeenCalledTimes(1);
      });

      it("stops, at its width, when told to stay before it is there", () => {
        vi.useFakeTimers();
        layoutAt(1400);
        const onExpanded = vi.fn();
        const { rerender } = render(expanding(false, onExpanded));
        rerender(expanding(true, onExpanded));
        act(() => vi.advanceTimersByTime(50));
        // A tab opened again meanwhile.
        rerender(expanding(false, onExpanded));
        act(() => vi.advanceTimersByTime(700));
        expect(onExpanded).not.toHaveBeenCalled();
        const [tree] = inspectorColumn().split(" ");
        expect(inspectorColumn()).toBe(
          `${tree} minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
        );
      });
    });

    it("doesn't animate an inspector shown from the start", () => {
      render(panes(false));
      expect(gridOf().className).not.toContain("transition-");
      expect(contentOf().className).not.toContain("inspector-entering");
    });
  });

  it("shows a stored max width restored in a narrow window at the floor-derived max, keeping the stored value", () => {
    useUi.setState({ inspectorWidth: INSPECTOR_WIDTH.max });
    layoutAt(1200);
    const handle = renderPanes();

    const floorMax = 1200 - EDITOR_MIN_WIDTH - 240;
    expect(handle).toHaveAttribute("aria-valuenow", String(floorMax));
    expect(handle).toHaveAttribute("aria-valuemax", String(floorMax));
    expect(inspectorColumn()).toBe(`240px minmax(0,1fr) ${floorMax}px`);
    expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.max);
  });

  it("gives the stored width back when the window widens again", () => {
    useUi.setState({ inspectorWidth: 900 });
    const resize = layoutAt(1200);
    const handle = renderPanes();
    resize(2000);
    expect(handle).toHaveAttribute("aria-valuenow", "900");
  });

  it("keeps a stored width wider than the max when a key asks past it", () => {
    useUi.setState({ inspectorWidth: 900 });
    const resize = layoutAt(1200);
    const handle = renderPanes();

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "End" });
    expect(useUi.getState().inspectorWidth).toBe(900);
    resize(2000);
    expect(handle).toHaveAttribute("aria-valuenow", "900");
  });

  it("keeps the stored width when the max is the minimum and a key asks narrower", () => {
    useUi.setState({ inspectorWidth: 700 });
    // 800 - 320 editor floor - 240 tree is under the minimum: max = 320.
    layoutAt(800);
    const handle = renderPanes();

    fireEvent.keyDown(handle, { key: "Home" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(useUi.getState().inspectorWidth).toBe(700);
  });

  it("resets a stored width wider than the max on a double-click", () => {
    useUi.setState({ inspectorWidth: 700 });
    // 910 - 320 editor floor - 240 tree = 350: under the 380 default.
    layoutAt(910);
    fireEvent.doubleClick(renderPanes());
    expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.default);
  });

  it("holds a drag and the End key under the floor-derived max", () => {
    layoutAt(1100);
    const handle = renderPanes();
    const floorMax = 1100 - EDITOR_MIN_WIDTH - 240;

    fireEvent.pointerDown(handle, { button: 0, clientX: 1000 });
    fireEvent.pointerMove(window, { clientX: 0 });
    fireEvent.pointerUp(window);
    expect(useUi.getState().inspectorWidth).toBe(floorMax);

    act(() => useUi.getState().setInspectorWidth(INSPECTOR_WIDTH.min));
    fireEvent.keyDown(handle, { key: "End" });
    expect(useUi.getState().inspectorWidth).toBe(floorMax);
  });

  describe("toggling Focus or the tree", () => {
    const grid = () =>
      screen
        .getByText("tree")
        .closest<HTMLElement>("[style*='grid-template-columns']")!;
    const EASE = "transition-[grid-template-columns]";

    afterEach(() => vi.useRealTimers());

    it("eases the columns to their new widths, on and off, as the sidebar does", () => {
      vi.useFakeTimers();
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      expect(grid()).not.toHaveClass(EASE);

      // On: eased from the render that changes the columns.
      act(() => useUi.setState({ focus: true }));
      expect(inspectorColumn()).toBe("40px minmax(0,1fr) 780px");
      expect(grid()).toHaveClass(EASE, "duration-200");
      act(() => vi.advanceTimersByTime(260));
      expect(grid()).not.toHaveClass(EASE);

      // Off, the same way back.
      act(() => useUi.setState({ focus: false }));
      expect(inspectorColumn()).toBe(
        `${TREE_WIDTH.default}px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(grid()).toHaveClass(EASE);
      act(() => vi.advanceTimersByTime(260));
      expect(grid()).not.toHaveClass(EASE);
    });

    it("keeps the tree through the ease, fading over the rail, then hides it", () => {
      vi.useFakeTimers();
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      const tree = screen.getByText("tree").parentElement!;

      act(() => useUi.setState({ focus: true }));
      // Still there, at its own width, fading; out of the tab order already.
      expect(screen.getByText("tree")).toBeVisible();
      expect(tree).toHaveClass("opacity-0");
      expect(tree).toHaveStyle({ width: `${TREE_WIDTH.default}px` });
      expect(tree).toHaveAttribute("inert");
      act(() => vi.advanceTimersByTime(260));
      expect(screen.getByText("tree")).not.toBeVisible();

      // Back: shown at once, fading in as the column uncovers it.
      act(() => useUi.setState({ focus: false }));
      expect(screen.getByText("tree")).toBeVisible();
      expect(tree).toHaveClass("pg-fade-in");
      expect(tree).not.toHaveAttribute("inert");
      act(() => vi.advanceTimersByTime(260));
      expect(tree).not.toHaveClass("absolute");
      expect(screen.getByText("tree")).toBeVisible();
    });

    it("eases the tree's own fold to its rail and back, as Focus does", () => {
      vi.useFakeTimers();
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      const tree = screen.getByText("tree").parentElement!;

      // Folded from the tree's own button: to the rail, the tree fading.
      act(() => useUi.getState().setTreeCollapsed(true));
      expect(inspectorColumn()).toBe(
        `40px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(grid()).toHaveClass(EASE);
      expect(tree).toHaveClass("opacity-0");
      act(() => vi.advanceTimersByTime(260));
      expect(grid()).not.toHaveClass(EASE);
      expect(screen.getByText("tree")).not.toBeVisible();

      // Unfolded from the rail: back to its width, the tree fading in.
      fireEvent.click(screen.getByRole("button", { name: "Show the files" }));
      expect(inspectorColumn()).toBe(
        `${TREE_WIDTH.default}px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(grid()).toHaveClass(EASE);
      expect(tree).toHaveClass("pg-fade-in");
      act(() => vi.advanceTimersByTime(260));
      expect(grid()).not.toHaveClass(EASE);
    });

    it("leaves the rail and the folded tree alone when the tree stays a rail", () => {
      vi.useFakeTimers();
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      useUi.setState({ treeCollapsed: true });
      renderPanes();

      // Folded, then into Focus: still a rail, so nothing fades.
      act(() => useUi.setState({ focus: true }));
      expect(grid()).toHaveClass(EASE);
      expect(
        screen.getByRole("button", { name: "Show the files" }),
      ).not.toHaveClass("pg-fade-in");
      expect(screen.getByText("tree")).not.toBeVisible();
    });

    it("keeps easing through a second toggle made before the first ends", () => {
      vi.useFakeTimers();
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      act(() => useUi.setState({ focus: true }));
      act(() => vi.advanceTimersByTime(150));
      act(() => useUi.setState({ focus: false }));
      // The first toggle's end would fall here; the second's has not.
      act(() => vi.advanceTimersByTime(150));
      expect(grid()).toHaveClass(EASE);
      act(() => vi.advanceTimersByTime(110));
      expect(grid()).not.toHaveClass(EASE);
    });

    it("follows a drag at once", () => {
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      const handle = renderPanes();
      drag(handle, 1000, 900);
      expect(grid()).not.toHaveClass(EASE);
    });
  });

  describe("in Focus", () => {
    beforeEach(() => useUi.setState({ focus: true }));

    it("snaps to 780 px with the tree as a rail, keeping the stored width", () => {
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      const handle = renderPanes();
      expect(inspectorColumn()).toBe("40px minmax(0,1fr) 780px");
      expect(handle).toHaveAttribute("aria-valuenow", "780");
      // The pane stops at the snap in Focus, so that is its minimum.
      expect(handle).toHaveAttribute("aria-valuemin", "780");
      expect(screen.getByText("tree")).not.toBeVisible();
      expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.default);
    });

    it("measures its max with the rail, not the full tree", () => {
      // 1200 - 320 for the editor - 240 would cap the snap at 640.
      vi.stubGlobal("innerWidth", 1500);
      layoutAt(1200);
      renderPanes();
      expect(inspectorColumn()).toBe("40px minmax(0,1fr) 780px");
    });

    it("snaps to 720 px on a laptop, with no tree column", () => {
      vi.stubGlobal("innerWidth", 1280);
      layoutAt(1200);
      renderPanes();
      expect(inspectorColumn()).toBe("0px minmax(0,1fr) 720px");
      expect(
        screen.queryByRole("button", { name: "Show the files" }),
      ).not.toBeInTheDocument();
    });

    it("stays under the max that leaves the editor its floor", () => {
      vi.stubGlobal("innerWidth", 1100);
      layoutAt(1000);
      renderPanes();
      expect(inspectorColumn()).toBe(
        `0px minmax(0,1fr) ${1000 - EDITOR_MIN_WIDTH}px`,
      );
    });

    it("resizes on a drag, from the snap, keeping Focus and the folds", () => {
      vi.stubGlobal("innerWidth", 1280);
      layoutAt(1200);
      const handle = renderPanes();
      fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
      fireEvent.pointerMove(window, { clientX: 460 });
      expect(useUi.getState().focus).toBe(true);
      expect(inspectorColumn()).toBe("0px minmax(0,1fr) 760px");
      fireEvent.pointerUp(window);
      expect(useUi.getState().inspectorWidth).toBe(760);
    });

    it("stops a narrowing drag at the snap, keeping the width from before", () => {
      vi.stubGlobal("innerWidth", 1280);
      layoutAt(1200);
      const handle = renderPanes();
      fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
      fireEvent.pointerMove(window, { clientX: 600 });
      fireEvent.pointerUp(window);
      expect(inspectorColumn()).toBe("0px minmax(0,1fr) 720px");
      expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.default);
    });

    it("brings a wider pane down no further than the snap", () => {
      useUi.setState({ inspectorWidth: 900 });
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      const handle = renderPanes();
      fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
      fireEvent.pointerMove(window, { clientX: 800 });
      fireEvent.pointerUp(window);
      expect(useUi.getState().inspectorWidth).toBe(780);
    });

    it("keeps a pane stored wider than 780 px, in Focus and after", () => {
      useUi.setState({ inspectorWidth: 900 });
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      expect(inspectorColumn()).toBe("40px minmax(0,1fr) 900px");
      act(() => useUi.getState().setFocus(false));
      expect(inspectorColumn()).toBe("240px minmax(0,1fr) 900px");
    });

    it("resets the stored width on a double-click, still showing the snap", () => {
      useUi.setState({ inspectorWidth: 900 });
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      const handle = renderPanes();
      fireEvent.doubleClick(handle);
      expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.default);
      expect(inspectorColumn()).toBe("40px minmax(0,1fr) 780px");
    });

    it("gives the stored width back when it ends", () => {
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      act(() => useUi.getState().setFocus(false));
      expect(inspectorColumn()).toBe(
        `240px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
    });
  });

  describe("the file tree", () => {
    it("widens on a drag of its right edge, and the inspector measures with it", () => {
      layoutAt(1200);
      renderPanes();
      drag(treeHandle()!, 240, 300);
      expect(useUi.getState().treeWidth).toBe(300);
      expect(inspectorColumn()).toBe(
        `300px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(useUi.getState().inspectorMaxWidth).toBe(
        1200 - EDITOR_MIN_WIDTH - 300,
      );
    });

    it("holds a drag under the max that leaves the editor and the inspector their floors", () => {
      layoutAt(1000);
      renderPanes();
      const treeMax = 1000 - EDITOR_MIN_WIDTH - INSPECTOR_WIDTH.min;
      drag(treeHandle()!, 240, 2000);
      expect(useUi.getState().treeWidth).toBe(treeMax);
      expect(treeHandle()).toHaveAttribute("aria-valuemax", String(treeMax));
    });

    it("puts its handle beside the editor, off the tree's scrollbar", () => {
      layoutAt(1500);
      renderPanes();
      const column = treeHandle()!.parentElement!;
      expect(column).toContainElement(screen.getByText("editor"));
      expect(column).not.toContainElement(screen.getByText("tree"));
    });

    it("resets its width on a double-click", () => {
      useUi.setState({ treeWidth: 400 });
      layoutAt(1500);
      renderPanes();
      fireEvent.doubleClick(treeHandle()!);
      expect(useUi.getState().treeWidth).toBe(TREE_WIDTH.default);
    });

    it("folds to a rail with no handle, and the rail unfolds it at the width it had", () => {
      useUi.setState({ treeWidth: 320, treeCollapsed: true });
      layoutAt(1500);
      renderPanes();
      expect(inspectorColumn()).toBe(
        `40px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(screen.getByText("tree")).not.toBeVisible();
      expect(treeHandle()).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Show the files" }));
      expect(useUi.getState().treeCollapsed).toBe(false);
      expect(inspectorColumn()).toBe(
        `320px minmax(0,1fr) ${INSPECTOR_WIDTH.default}px`,
      );
      expect(screen.getByText("tree")).toBeVisible();
    });

    it("shows a rail when folded on a laptop too", () => {
      useUi.setState({ treeCollapsed: true });
      vi.stubGlobal("innerWidth", 1280);
      layoutAt(1200);
      renderPanes();
      expect(
        screen.getByRole("button", { name: "Show the files" }),
      ).toHaveAttribute("title", "Show the files");
    });

    it("has no handle in Focus, and its rail there leaves Focus unfolded", () => {
      useUi.setState({ treeCollapsed: true, focus: true });
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
      renderPanes();
      expect(treeHandle()).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show the files" }));
      expect(useUi.getState().focus).toBe(false);
      expect(useUi.getState().treeCollapsed).toBe(false);
      expect(treeHandle()).toBeInTheDocument();
    });
  });

  describe("keyboard focus across a fold", () => {
    /** A tree whose header button folds it, as FileTree's does. */
    function renderWithToggle() {
      render(
        <PolicyPanes
          tree={
            <button
              data-tree-toggle
              onClick={() => useUi.getState().setTreeCollapsed(true)}
            >
              Hide the files
            </button>
          }
          editor={<p>editor</p>}
          inspector={null}
        />,
      );
    }
    const hide = () => screen.getByRole("button", { name: "Hide the files" });
    const rail = () => screen.getByRole("button", { name: "Show the files" });

    beforeEach(() => {
      vi.stubGlobal("innerWidth", 1600);
      layoutAt(1500);
    });

    it("moves to the rail on a fold, and back to the hide button on unfold", () => {
      renderWithToggle();
      hide().focus();
      fireEvent.click(hide());
      expect(rail()).toHaveFocus();
      fireEvent.click(rail());
      expect(hide()).toHaveFocus();
    });

    it("lands on the hide button when the rail leaves Focus", () => {
      useUi.setState({ focus: true });
      renderWithToggle();
      rail().focus();
      fireEvent.click(rail());
      expect(hide()).toHaveFocus();
    });

    it("takes no focus for a fold restored on load", () => {
      useUi.setState({ treeCollapsed: true });
      renderWithToggle();
      expect(document.body).toHaveFocus();
    });

    it("takes no focus when Focus mode starts or ends on its own", () => {
      renderWithToggle();
      act(() => useUi.getState().setFocus(true));
      expect(document.body).toHaveFocus();
      act(() => useUi.getState().setFocus(false));
      expect(document.body).toHaveFocus();
    });
  });
});
