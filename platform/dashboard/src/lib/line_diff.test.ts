import { describe, expect, it } from "vitest";

import { changedLines } from "./line_diff";

describe("changedLines", () => {
  it("marks a rewritten line", () => {
    expect(changedLines("a\nb\nc\n", "a\nB\nc\n")).toEqual([2]);
  });

  it("marks added lines, not the unchanged ones around them", () => {
    expect(changedLines("a\nb\n", "a\nb\nx\ny\n")).toEqual([3, 4]);
    expect(changedLines("a\nb", "x\na\nb")).toEqual([1]);
  });

  it("marks nothing for lines only removed", () => {
    expect(changedLines("a\nb\nc\n", "a\nc\n")).toEqual([]);
  });

  it("marks nothing when the text did not change", () => {
    expect(changedLines("a\nb\n", "a\nb\n")).toEqual([]);
  });

  it("marks a created file whole", () => {
    expect(changedLines(null, "a\nb\n")).toEqual([1, 2]);
  });
});
