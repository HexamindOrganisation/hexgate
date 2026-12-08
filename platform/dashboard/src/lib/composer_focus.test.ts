import { afterEach, describe, expect, it, vi } from "vitest";

import { passComposerFocus, takeComposerFocus } from "./composer_focus";

describe("composer focus", () => {
  afterEach(() => vi.useRealTimers());

  it("is taken by the next composer, then no more", () => {
    vi.useFakeTimers();
    expect(takeComposerFocus()).toBe(false);
    passComposerFocus();
    expect(takeComposerFocus()).toBe(true);
    // A render run twice in the same task reads it twice.
    expect(takeComposerFocus()).toBe(true);
    vi.advanceTimersByTime(0);
    expect(takeComposerFocus()).toBe(false);
  });

  it("goes stale when nothing takes it", () => {
    vi.useFakeTimers();
    passComposerFocus();
    vi.advanceTimersByTime(2000);
    expect(takeComposerFocus()).toBe(false);
  });
});
