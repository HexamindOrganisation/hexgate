import { describe, expect, it } from "vitest";

import { hiddenByShrink } from "./keepCursorInView";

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
