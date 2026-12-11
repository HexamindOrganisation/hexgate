/**
 * Focus mode: the snapped width, the tree's column, the laptop breakpoint,
 * and the ways in and out.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook } from "@testing-library/react";

import {
  focusDragWidth,
  focusWidth,
  treeColumn,
  useFocusShortcuts,
  useLaptop,
} from "@/lib/focus_mode";
import { useUi } from "@/lib/ui";

describe("focusWidth", () => {
  it("is 780 px on a wide screen and 720 on a laptop", () => {
    expect(focusWidth(false, 380, 960)).toBe(780);
    expect(focusWidth(true, 380, 960)).toBe(720);
  });

  it("keeps a pane already wider than that", () => {
    expect(focusWidth(false, 900, 960)).toBe(900);
  });

  it("never passes the widest the pane may be", () => {
    expect(focusWidth(false, 380, 600)).toBe(600);
  });
});

describe("focusDragWidth", () => {
  it("stores a drag past the snap", () => {
    expect(focusDragWidth(800, 380, false, 960)).toBe(800);
  });

  it("stops at the snap, keeping a narrower width from before", () => {
    expect(focusDragWidth(700, 380, false, 960)).toBe(380);
    expect(focusDragWidth(700, 900, false, 960)).toBe(780);
    expect(focusDragWidth(700, 900, true, 960)).toBe(720);
  });
});

describe("treeColumn", () => {
  it("is the tree's width outside Focus, a rail in Focus, nothing on a laptop", () => {
    expect(treeColumn(false, true, false, 300)).toBe(300);
    expect(treeColumn(true, false, false, 300)).toBe(40);
    expect(treeColumn(true, true, false, 300)).toBe(0);
  });

  it("is a rail when folded outside Focus, on any screen, and Focus wins", () => {
    expect(treeColumn(false, false, true, 300)).toBe(40);
    expect(treeColumn(false, true, true, 300)).toBe(40);
    expect(treeColumn(true, true, true, 300)).toBe(0);
  });
});

describe("useLaptop", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("follows the window across 1440 px", () => {
    vi.stubGlobal("innerWidth", 1440);
    const { result } = renderHook(() => useLaptop());
    expect(result.current).toBe(false);
    vi.stubGlobal("innerWidth", 1439);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(result.current).toBe(true);
  });
});

describe("useFocusShortcuts", () => {
  beforeEach(() => useUi.setState({ focus: false }));

  function renderFocus(projectId = "p1") {
    return renderHook(
      ({ pid }) => {
        useFocusShortcuts(pid);
        return useUi((s) => s.focus);
      },
      { initialProps: { pid: projectId } },
    );
  }

  const enterFocus = () => act(() => useUi.getState().setFocus(true));

  it("toggles on ⌘. and Ctrl+., but not while typing", () => {
    const { result } = renderFocus();
    act(() => {
      fireEvent.keyDown(window, { key: ".", metaKey: true });
    });
    expect(result.current).toBe(true);
    act(() => {
      fireEvent.keyDown(window, { key: ".", ctrlKey: true });
    });
    expect(result.current).toBe(false);
    // An AZERTY Mac types "." with Shift.
    act(() => {
      fireEvent.keyDown(window, { key: ".", metaKey: true, shiftKey: true });
    });
    expect(result.current).toBe(true);
    act(() => useUi.getState().setFocus(false));

    const box = document.createElement("textarea");
    document.body.appendChild(box);
    act(() => {
      fireEvent.keyDown(box, { key: ".", metaKey: true });
    });
    expect(result.current).toBe(false);
    box.remove();
  });

  it("ends on Esc", () => {
    const { result } = renderFocus();
    enterFocus();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(result.current).toBe(false);
  });

  it("leaves Esc to the chat box and to an IME composition", () => {
    const { result } = renderFocus();
    enterFocus();
    const box = document.createElement("textarea");
    document.body.appendChild(box);
    act(() => {
      fireEvent.keyDown(box, { key: "Escape" });
    });
    expect(result.current).toBe(true);
    box.remove();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    });
    act(() => {
      fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    });
    expect(result.current).toBe(true);
  });

  it("leaves Esc to the editor's search panel", () => {
    const { result } = renderFocus();
    enterFocus();
    const editor = document.createElement("div");
    editor.className = "cm-editor";
    const search = document.createElement("input");
    editor.appendChild(search);
    document.body.appendChild(editor);
    act(() => {
      fireEvent.keyDown(search, { key: "Escape" });
    });
    expect(result.current).toBe(true);
    editor.remove();
  });

  it("leaves Esc to an open dialog, and to a handler that used it", () => {
    const { result } = renderFocus();
    enterFocus();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(result.current).toBe(true);
    dialog.remove();

    const used = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    used.preventDefault();
    act(() => {
      window.dispatchEvent(used);
    });
    expect(result.current).toBe(true);
  });

  it("ends with the page and with its project", () => {
    const { rerender, unmount } = renderFocus();
    enterFocus();
    expect(useUi.getState().focus).toBe(true);
    rerender({ pid: "p2" });
    expect(useUi.getState().focus).toBe(false);
    enterFocus();
    unmount();
    expect(useUi.getState().focus).toBe(false);
  });
});
