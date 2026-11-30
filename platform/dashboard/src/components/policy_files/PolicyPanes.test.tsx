/**
 * PolicyPanes tests — the grid measures itself and keeps the editor its
 * floor: a stored width too wide for the window is shown narrower, and the
 * stored width is left as it was.
 */

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { EDITOR_MIN_WIDTH, INSPECTOR_WIDTH, useUi } from "@/lib/ui";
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
  return screen.getByRole("separator");
}

const inspectorColumn = () =>
  screen.getByText("tree").parentElement!.parentElement!.style
    .gridTemplateColumns;

describe("PolicyPanes", () => {
  beforeEach(() => {
    useUi.setState({
      inspectorWidth: INSPECTOR_WIDTH.default,
      inspectorMaxWidth: INSPECTOR_WIDTH.max,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
});
