import { afterEach, describe, expect, it } from "vitest";

import {
  clearComposerDrafts,
  focusComposer,
  rememberCaret,
} from "./composer_drafts";

function box(value: string): HTMLTextAreaElement {
  const el = document.createElement("textarea");
  el.value = value;
  document.body.append(el);
  return el;
}

afterEach(() => {
  clearComposerDrafts();
  document.body.replaceChildren();
});

describe("focusComposer", () => {
  it("puts the caret back where it stood in the draft", () => {
    rememberCaret("p1", 2, 5);
    const el = box("hello world");
    focusComposer(el, "p1");
    expect(el).toHaveFocus();
    expect([el.selectionStart, el.selectionEnd]).toEqual([2, 5]);
  });

  it("puts it at the end with nothing remembered", () => {
    const el = box("hello");
    focusComposer(el, "p1");
    expect([el.selectionStart, el.selectionEnd]).toEqual([5, 5]);
  });

  it("keeps it within a shorter text", () => {
    rememberCaret("p1", 9, 12);
    const el = box("hi");
    focusComposer(el, "p1");
    expect([el.selectionStart, el.selectionEnd]).toEqual([2, 2]);
  });

  it("does nothing with no box", () => {
    expect(() => focusComposer(null, "p1")).not.toThrow();
  });

  it("forgets the carets with the drafts", () => {
    rememberCaret("p1", 1, 1);
    clearComposerDrafts();
    const el = box("abc");
    focusComposer(el, "p1");
    expect([el.selectionStart, el.selectionEnd]).toEqual([3, 3]);
  });
});
