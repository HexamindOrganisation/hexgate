import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";

import { hiddenByShrink, keepCursorInView } from "./keepCursorInView";

// The editor shrank by 45px (the diagnostics bar appeared): its visible area
// now ends at 817 where it ended at 862.
const SHRINK = { before: 700, after: 655, visibleBottom: 817, focused: true };

describe("hiddenByShrink", () => {
  it("brings back a cursor the shrink hid", () => {
    expect(hiddenByShrink({ ...SHRINK, cursorBottom: 857 })).toBe(true);
  });

  it("leaves a cursor still in sight", () => {
    expect(hiddenByShrink({ ...SHRINK, cursorBottom: 800 })).toBe(false);
  });

  it("leaves a cursor that was out of sight before, scrolled away from", () => {
    expect(hiddenByShrink({ ...SHRINK, cursorBottom: 1200 })).toBe(false);
  });

  it("does nothing when the editor grew or isn't focused", () => {
    expect(hiddenByShrink({ ...SHRINK, before: 600, cursorBottom: 857 })).toBe(
      false,
    );
    expect(
      hiddenByShrink({ ...SHRINK, focused: false, cursorBottom: 857 }),
    ).toBe(false);
  });
});

describe("keepCursorInView", () => {
  let view: EditorView | null = null;

  afterEach(() => {
    view?.destroy();
    view = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * An editor `before` px tall, then shrunk to `after`, its cursor ending at
   * `cursorBottom` (null: no coordinates). jsdom lays nothing out, so the
   * sizes are stubbed and the plugin's update is driven by hand; returns
   * what it dispatched once its measure ran.
   */
  function shrink(after: number, cursorBottom: number | null, focused = true) {
    vi.useFakeTimers();
    let height = 700;
    view = new EditorView({
      state: EditorState.create({
        doc: "a\nb\nc",
        extensions: keepCursorInView,
      }),
      parent: document.body,
    });
    const v = view;
    Object.defineProperty(v.scrollDOM, "clientHeight", { get: () => height });
    vi.spyOn(v.scrollDOM, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 500, 817),
    );
    vi.spyOn(v, "coordsAtPos").mockReturnValue(
      cursorBottom === null
        ? null
        : { left: 0, right: 0, top: cursorBottom - 20, bottom: cursorBottom },
    );
    Object.defineProperty(v, "hasFocus", { get: () => focused });
    const plugin = v.plugin(keepCursorInView)!;
    const measure = vi.spyOn(v, "requestMeasure");
    // Caught, not run: scrolling measures text, which jsdom cannot.
    const dispatch = vi.spyOn(v, "dispatch").mockImplementation(() => {});
    /** One geometry update, its measure run by hand. */
    const resized = () => {
      measure.mockClear();
      plugin.update({ geometryChanged: true, view: v } as ViewUpdate);
      const spec = measure.mock.calls[0][0]!;
      spec.write?.(spec.read(v), v);
      vi.runAllTimers();
    };
    // An update with no change of geometry measures nothing.
    plugin.update({ geometryChanged: false, view: v } as ViewUpdate);
    expect(measure).not.toHaveBeenCalled();
    // The editor at 700px (jsdom read 0 at creation), then shrunk.
    resized();
    height = after;
    resized();
    return dispatch;
  }

  it("scrolls the cursor back when the shrink hid it", () => {
    const dispatch = shrink(655, 857);
    expect(dispatch).toHaveBeenCalledTimes(1);
    // An effect and no change to the text: the scroll request alone.
    const spec = dispatch.mock.calls[0][0] as {
      effects?: unknown;
      changes?: unknown;
    };
    expect(spec.effects).toBeDefined();
    expect(spec.changes).toBeUndefined();
  });

  it("leaves the editor alone when the cursor is still in sight", () => {
    expect(shrink(655, 800)).not.toHaveBeenCalled();
  });

  it("leaves it alone with no cursor coordinates, or no focus", () => {
    expect(shrink(655, null)).not.toHaveBeenCalled();
    view?.destroy();
    view = null;
    expect(shrink(655, 857, false)).not.toHaveBeenCalled();
  });
});
