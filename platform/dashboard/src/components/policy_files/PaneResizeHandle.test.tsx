/**
 * PaneResizeHandle tests — a drag and the arrow keys change the width, the
 * width never leaves its bounds, and a double-click resets it. The handle is
 * wired to the UI store at the inspector's fixed bounds; PolicyPanes.test.tsx
 * covers the max measured from the layout and the tree's right-edge handle.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { INSPECTOR_WIDTH, useUi } from "@/lib/ui";
import { PaneResizeHandle } from "./PaneResizeHandle";

function Harness({ edge = "left" }: { edge?: "left" | "right" }) {
  const width = useUi((s) => s.inspectorWidth);
  const setWidth = useUi((s) => s.setInspectorWidth);
  const reset = useUi((s) => s.resetInspectorWidth);
  return (
    <PaneResizeHandle
      edge={edge}
      label="inspector"
      width={width}
      min={INSPECTOR_WIDTH.min}
      max={INSPECTOR_WIDTH.max}
      onResize={setWidth}
      onReset={reset}
    />
  );
}

const width = () => useUi.getState().inspectorWidth;

function drag(handle: HTMLElement, fromX: number, toX: number) {
  fireEvent.pointerDown(handle, { button: 0, clientX: fromX });
  fireEvent.pointerMove(window, { clientX: toX });
  fireEvent.pointerUp(window, { clientX: toX });
}

describe("PaneResizeHandle", () => {
  beforeEach(() => {
    useUi.setState({
      inspectorWidth: INSPECTOR_WIDTH.default,
      inspectorMaxWidth: INSPECTOR_WIDTH.max,
    });
  });

  it("widens the pane on a drag to the left, narrows it to the right", () => {
    render(<Harness />);
    const handle = screen.getByRole("separator", { name: "Resize inspector" });

    drag(handle, 1000, 900);
    expect(width()).toBe(INSPECTOR_WIDTH.default + 100);
    expect(handle).toHaveAttribute("aria-valuenow", String(width()));

    drag(handle, 900, 950);
    expect(width()).toBe(INSPECTOR_WIDTH.default + 50);
  });

  it("holds a drag past either bound at that bound", () => {
    render(<Harness />);
    const handle = screen.getByRole("separator");

    drag(handle, 1000, 0);
    expect(width()).toBe(INSPECTOR_WIDTH.max);
    drag(handle, 0, 2000);
    expect(width()).toBe(INSPECTOR_WIDTH.min);
  });

  it("stops following the pointer once it is released", () => {
    render(<Harness />);
    drag(screen.getByRole("separator"), 1000, 900);
    fireEvent.pointerMove(window, { clientX: 500 });
    expect(width()).toBe(INSPECTOR_WIDTH.default + 100);
  });

  it("steps with the arrow keys and stays within bounds", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    screen.getByRole("separator").focus();

    await user.keyboard("{ArrowLeft}");
    expect(width()).toBe(INSPECTOR_WIDTH.default + 16);
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(width()).toBe(INSPECTOR_WIDTH.default - 16);
    await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(width()).toBe(INSPECTOR_WIDTH.default + 48);

    await user.keyboard("{End}{ArrowLeft}");
    expect(width()).toBe(INSPECTOR_WIDTH.max);
    await user.keyboard("{Home}{ArrowRight}");
    expect(width()).toBe(INSPECTOR_WIDTH.min);
  });

  it("resets to the default width on a double-click", async () => {
    const user = userEvent.setup();
    useUi.setState({ inspectorWidth: 600 });
    render(<Harness />);
    await user.dblClick(screen.getByRole("separator"));
    expect(width()).toBe(INSPECTOR_WIDTH.default);
  });

  describe("on a right edge", () => {
    it("widens the pane on a drag to the right, narrows it to the left", () => {
      render(<Harness edge="right" />);
      const handle = screen.getByRole("separator");
      drag(handle, 400, 500);
      expect(width()).toBe(INSPECTOR_WIDTH.default + 100);
      drag(handle, 500, 450);
      expect(width()).toBe(INSPECTOR_WIDTH.default + 50);
    });

    it("widens on ArrowRight and narrows on ArrowLeft", async () => {
      const user = userEvent.setup();
      render(<Harness edge="right" />);
      screen.getByRole("separator").focus();
      await user.keyboard("{ArrowRight}");
      expect(width()).toBe(INSPECTOR_WIDTH.default + 16);
      await user.keyboard("{ArrowLeft}{ArrowLeft}");
      expect(width()).toBe(INSPECTOR_WIDTH.default - 16);
    });
  });
});
