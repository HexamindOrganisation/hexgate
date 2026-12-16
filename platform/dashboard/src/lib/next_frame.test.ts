import { afterEach, describe, expect, it, vi } from "vitest";

import { afterLayout, nextFrame } from "./next_frame";

describe("nextFrame", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("falls back to a timer where frames don't run, and cancels", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", undefined);
    const run = vi.fn();
    nextFrame(run);
    vi.advanceTimersByTime(16);
    expect(run).toHaveBeenCalledOnce();
    const dropped = vi.fn();
    nextFrame(dropped)();
    vi.advanceTimersByTime(32);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("runs afterLayout two frames on, unless cancelled", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", undefined);
    const run = vi.fn();
    afterLayout(run);
    vi.advanceTimersByTime(16);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(run).toHaveBeenCalledOnce();
    const dropped = vi.fn();
    const cancel = afterLayout(dropped);
    vi.advanceTimersByTime(16);
    cancel();
    vi.advanceTimersByTime(32);
    expect(dropped).not.toHaveBeenCalled();
  });
});
