/**
 * Unit tests for the persisted UI-preference store.
 *
 * Two things worth pinning: the toggle actually flips the flag, and the
 * value round-trips through localStorage under the expected key so a
 * collapse survives a reload.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EDITOR_MIN_WIDTH,
  INSPECTOR_WIDTH,
  inspectorMaxFor,
  selectInspectorWidth,
  selectSidebarCollapsed,
  selectTreeWidth,
  TREE_WIDTH,
  treeMaxFor,
  useUi,
} from "@/lib/ui";

describe("useUi", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useUi.setState({
      sidebarCollapsed: false,
      focus: false,
      quickstartOpen: false,
      quickstartSeen: false,
      quickstartStep: 0,
      inspectorWidth: INSPECTOR_WIDTH.default,
      inspectorMaxWidth: INSPECTOR_WIDTH.max,
      treeWidth: TREE_WIDTH.default,
      treeMaxWidth: TREE_WIDTH.max,
      treeCollapsed: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("starts expanded", () => {
    expect(useUi.getState().sidebarCollapsed).toBe(false);
  });

  it("toggleSidebar flips the flag both ways", () => {
    useUi.getState().toggleSidebar();
    expect(useUi.getState().sidebarCollapsed).toBe(true);
    useUi.getState().toggleSidebar();
    expect(useUi.getState().sidebarCollapsed).toBe(false);
  });

  it("toggleSidebar ends Focus instead of flipping the hidden choice", () => {
    useUi.getState().setFocus(true);
    expect(selectSidebarCollapsed(useUi.getState())).toBe(true);
    useUi.getState().toggleSidebar();
    expect(useUi.getState().focus).toBe(false);
    expect(useUi.getState().sidebarCollapsed).toBe(false);
  });

  it("never persists Focus mode", () => {
    useUi.getState().setFocus(true);
    useUi.getState().toggleSidebar();
    expect(window.localStorage.getItem("hexgate-ui")).not.toContain("focus");
  });

  it("persists the collapsed state to localStorage", () => {
    useUi.getState().toggleSidebar();
    const raw = window.localStorage.getItem("hexgate-ui");
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).state.sidebarCollapsed).toBe(true);
  });

  it("closing the quickstart marks it seen", () => {
    useUi.getState().openQuickstart();
    expect(useUi.getState().quickstartOpen).toBe(true);
    useUi.getState().closeQuickstart();
    expect(useUi.getState().quickstartOpen).toBe(false);
    expect(useUi.getState().quickstartSeen).toBe(true);
  });

  it("persists quickstartSeen but never the open state", () => {
    useUi.getState().openQuickstart();
    useUi.getState().closeQuickstart();
    useUi.getState().openQuickstart();
    const state = JSON.parse(window.localStorage.getItem("hexgate-ui")!).state;
    expect(state.quickstartSeen).toBe(true);
    expect(state).not.toHaveProperty("quickstartOpen");
  });

  it("opens at a given step, else where it was left; reset rewinds", () => {
    useUi.getState().openQuickstart(3);
    expect(useUi.getState().quickstartStep).toBe(3);
    useUi.getState().closeQuickstart();
    useUi.getState().openQuickstart();
    expect(useUi.getState().quickstartStep).toBe(3);
    useUi.getState().closeQuickstart({ reset: true });
    expect(useUi.getState().quickstartStep).toBe(0);
  });

  it("starts the inspector at its default width, max unconstrained", () => {
    const initial = useUi.getInitialState();
    expect(initial.inspectorWidth).toBe(INSPECTOR_WIDTH.default);
    expect(initial.inspectorMaxWidth).toBe(INSPECTOR_WIDTH.max);
  });

  it("clamps a width set from the page to the inspector's bounds", () => {
    const { setInspectorWidth } = useUi.getState();
    setInspectorWidth(10_000);
    expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.max);
    setInspectorWidth(0);
    expect(useUi.getState().inspectorWidth).toBe(INSPECTOR_WIDTH.min);
    setInspectorWidth(500.4);
    expect(useUi.getState().inspectorWidth).toBe(500);
  });

  it("clamps a width set from the page to the current max", () => {
    useUi.getState().setInspectorMaxWidth(600);
    useUi.getState().setInspectorWidth(780);
    expect(useUi.getState().inspectorWidth).toBe(600);
  });

  it("shows the stored width held under the current max", () => {
    useUi.setState({ inspectorWidth: 900, inspectorMaxWidth: 500 });
    expect(selectInspectorWidth(useUi.getState())).toBe(500);
    expect(useUi.getState().inspectorWidth).toBe(900);
  });

  it("derives the max from the editor's floor, within the bounds", () => {
    // 1600 - 320 editor floor - 240 tree = 1040, over the 960 bound.
    expect(inspectorMaxFor(1600, 240)).toBe(INSPECTOR_WIDTH.max);
    expect(inspectorMaxFor(1200, 240)).toBe(1200 - EDITOR_MIN_WIDTH - 240);
    // Too narrow for both: the inspector's minimum wins.
    expect(inspectorMaxFor(700, 240)).toBe(INSPECTOR_WIDTH.min);
  });

  it("persists the inspector width to localStorage", () => {
    useUi.getState().setInspectorWidth(512);
    const state = JSON.parse(window.localStorage.getItem("hexgate-ui")!).state;
    expect(state.inspectorWidth).toBe(512);
  });

  it("clamps the tree's width to its bounds and the current max", () => {
    const { setTreeWidth, setTreeMaxWidth } = useUi.getState();
    setTreeWidth(0);
    expect(useUi.getState().treeWidth).toBe(TREE_WIDTH.min);
    setTreeWidth(10_000);
    expect(useUi.getState().treeWidth).toBe(TREE_WIDTH.max);
    setTreeMaxWidth(300);
    setTreeWidth(10_000);
    // At the shown cap already: the wider stored width is kept.
    expect(useUi.getState().treeWidth).toBe(TREE_WIDTH.max);
    expect(selectTreeWidth(useUi.getState())).toBe(300);
  });

  it("derives the tree's max with the editor and the inspector at their floors", () => {
    expect(treeMaxFor(2000)).toBe(TREE_WIDTH.max);
    expect(treeMaxFor(1000)).toBe(
      1000 - EDITOR_MIN_WIDTH - INSPECTOR_WIDTH.min,
    );
    expect(treeMaxFor(600)).toBe(TREE_WIDTH.min);
  });

  it("keeps the tree's width while it is folded", () => {
    useUi.getState().setTreeWidth(320);
    useUi.getState().setTreeCollapsed(true);
    useUi.getState().setTreeCollapsed(false);
    expect(useUi.getState().treeWidth).toBe(320);
  });

  it("persists the tree's width and folded state", () => {
    useUi.getState().setTreeWidth(300);
    useUi.getState().setTreeCollapsed(true);
    const state = JSON.parse(window.localStorage.getItem("hexgate-ui")!).state;
    expect(state.treeWidth).toBe(300);
    expect(state.treeCollapsed).toBe(true);
    expect(state).not.toHaveProperty("treeMaxWidth");
  });

  it("still folds the tree when storage refuses the write", () => {
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    expect(() => useUi.getState().setTreeCollapsed(true)).not.toThrow();
    expect(useUi.getState().treeCollapsed).toBe(true);
  });

  it("clears its storage without throwing when storage refuses", () => {
    vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => useUi.persist.clearStorage()).not.toThrow();
  });
});
