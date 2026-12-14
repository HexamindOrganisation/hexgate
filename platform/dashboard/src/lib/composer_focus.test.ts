import { afterEach, describe, expect, it, vi } from "vitest";

import { passComposerFocus, takeComposerFocus } from "./composer_focus";

describe("composer focus", () => {
  afterEach(() => vi.useRealTimers());

  it("is taken by the next composer, then no more", () => {
    vi.useFakeTimers();
    expect(takeComposerFocus("p1")).toBe(false);
    passComposerFocus("p1");
    expect(takeComposerFocus("p1")).toBe(true);
    // A render run twice in the same task reads it twice.
    expect(takeComposerFocus("p1")).toBe(true);
    vi.advanceTimersByTime(0);
    expect(takeComposerFocus("p1")).toBe(false);
  });

  it("is not taken by another project's composer", () => {
    vi.useFakeTimers();
    passComposerFocus("p1");
    expect(takeComposerFocus("p2")).toBe(false);
  });

  it("goes stale when nothing takes it", () => {
    vi.useFakeTimers();
    passComposerFocus("p1");
    vi.advanceTimersByTime(2000);
    expect(takeComposerFocus("p1")).toBe(false);
  });
});
