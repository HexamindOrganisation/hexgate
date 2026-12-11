/**
 * FilesDiff renders a change's file as a unified diff: the removed lines
 * above the new text, and a created file as all added.
 */

import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { getChunks } from "@codemirror/merge";
import { EditorView } from "@codemirror/view";

import { changedLines } from "@/lib/line_diff";

import { FilesDiff } from "./FilesDiff";

const BEFORE = "a: 1\nrefund_cap: 1000\nb: 2\n";
const AFTER = "a: 1\nrefund_cap: 500\nb: 2\n";

describe("FilesDiff", () => {
  it("shows the removed line above the line that replaced it", () => {
    const { container } = render(<FilesDiff before={BEFORE} after={AFTER} />);
    const deleted = container.querySelector(".cm-deletedChunk");
    expect(deleted).toHaveTextContent("refund_cap: 1000");
    const changed = [...container.querySelectorAll(".cm-changedLine")];
    expect(changed.map((l) => l.textContent)).toEqual(["refund_cap: 500"]);
  });

  it("shows a created file as added, with nothing removed", () => {
    const { container } = render(<FilesDiff before={null} after={AFTER} />);
    const removed = [...container.querySelectorAll(".cm-deletedChunk")];
    expect(removed.map((c) => c.textContent).join("")).toBe("");
    expect(container.querySelectorAll(".cm-changedLine").length).toBe(3);
  });

  it("cannot be edited", () => {
    const { container } = render(<FilesDiff before={BEFORE} after={AFTER} />);
    expect(
      container.querySelector(".cm-content")?.getAttribute("contenteditable"),
    ).toBe("false");
  });

  it("marks the same lines the editor marks, on a rewrite big enough to coarsen the diff", () => {
    // Every third line of 1200 rewritten: past the scan limit, so a diff run
    // with another setting finds different lines.
    const rows = (f: (i: number) => string) =>
      Array.from({ length: 1200 }, (_, i) => f(i)).join("\n");
    const before = rows((i) => `  tool_${i}: allow`);
    const after = rows((i) => `  tool_${i}: ${i % 3 ? "allow" : "deny"}`);
    const { container } = render(<FilesDiff before={before} after={after} />);
    const view = EditorView.findFromDOM(
      container.querySelector(".cm-editor") as HTMLElement,
    );
    const doc = view!.state.doc;
    const lines: number[] = [];
    for (const c of getChunks(view!.state)!.chunks) {
      if (c.toB <= c.fromB) continue;
      const last = doc.lineAt(c.endB).number;
      for (let n = doc.lineAt(c.fromB).number; n <= last; n++) lines.push(n);
    }
    expect(lines).toEqual(changedLines(before, after));
  });
});
