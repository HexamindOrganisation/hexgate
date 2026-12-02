import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import {
  assistantLineMarks,
  policyModeDecorations,
  setAssistantLines,
} from "./decorations";

/**
 * Build a real EditorView, run the ViewPlugin, return the ranges it
 * decorated as `[from, to, class]` tuples. Avoids JSDOM-rendered DOM
 * inspection — we're testing the decoration set the plugin produces,
 * not how CodeMirror paints it.
 */
function decoratedRanges(doc: string): Array<[number, number, string]> {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [policyModeDecorations] }),
  });
  const plugin = view.plugin(policyModeDecorations);
  const out: Array<[number, number, string]> = [];
  // The plugin's decoration set carries one mark per match; iterate
  // via the public RangeSet cursor.
  const cursor = plugin?.decorations?.iter();
  while (cursor?.value) {
    // `Decoration.mark({ class })` stores spec in `value.spec`.
    const cls = (cursor.value.spec as { class?: string }).class ?? "";
    out.push([cursor.from, cursor.to, cls]);
    cursor.next();
  }
  view.destroy();
  return out;
}

describe("policyModeDecorations", () => {
  it("decorates `mode: deny` with cm-policy-deny", () => {
    const doc = "default_policy:\n  mode: deny\n";
    const ranges = decoratedRanges(doc);
    expect(ranges).toHaveLength(1);
    const [from, to, cls] = ranges[0];
    expect(doc.slice(from, to)).toBe("deny");
    expect(cls).toBe("cm-policy-deny");
  });

  it("decorates `mode: allow` with cm-policy-allow", () => {
    const ranges = decoratedRanges(
      "tools:\n  refund_order:\n    mode: allow\n",
    );
    expect(ranges).toHaveLength(1);
    expect(ranges[0][2]).toBe("cm-policy-allow");
  });

  it("decorates `mode: approval_required` with cm-policy-approval", () => {
    const ranges = decoratedRanges("  mode: approval_required\n");
    expect(ranges).toHaveLength(1);
    expect(ranges[0][2]).toBe("cm-policy-approval");
  });

  it("produces one decoration per matching line", () => {
    const doc = [
      "default_policy:",
      "  mode: deny",
      "tools:",
      "  read_file:",
      "    mode: allow",
      "  write_file:",
      "    mode: approval_required",
      "",
    ].join("\n");
    const ranges = decoratedRanges(doc);
    expect(ranges.map((r) => r[2])).toEqual([
      "cm-policy-deny",
      "cm-policy-allow",
      "cm-policy-approval",
    ]);
  });

  it("ignores `mode:` followed by an unknown value", () => {
    // The validator catches unknown modes; the editor doesn't try to
    // semantic-color them. Plain foreground is the right "I don't know
    // what this is" fallback.
    expect(decoratedRanges("  mode: maybe\n")).toEqual([]);
  });

  it("ignores `mode:` lines that lack a value", () => {
    expect(decoratedRanges("  mode:\n  mode:    \n")).toEqual([]);
  });

  it("does not match values used outside a `mode:` key", () => {
    // The word `allow` appears inside a comment / quoted string here —
    // neither is a YAML key-value pair on its own line, so the regex
    // anchored to ^...mode:...$ correctly leaves them alone.
    const doc = '# the allow path\ndescription: "allow refunds"\n';
    expect(decoratedRanges(doc)).toEqual([]);
  });
});

describe("assistantLineMarks", () => {
  /** The decoration set the field provides to the editor. */
  function paintedLines(state: EditorState) {
    const sets = state.facet(EditorView.decorations);
    const set = sets.find((d) => typeof d !== "function");
    if (!set || typeof set === "function") throw new Error("no marks");
    return set;
  }

  /** The 1-based lines carrying the assistant's line class. */
  function marked(state: EditorState): number[] {
    const out: number[] = [];
    const cursor = paintedLines(state).iter();
    for (; cursor.value; cursor.next()) {
      expect(cursor.value.spec.class).toBe("cm-assistant-line");
      out.push(state.doc.lineAt(cursor.from).number);
    }
    return out;
  }

  const start = (doc: string) =>
    EditorState.create({ doc, extensions: [assistantLineMarks] });

  it("paints no line until told", () => {
    expect(marked(start("a\nb\n"))).toEqual([]);
  });

  it("paints the lines it is given, and an empty list clears them", () => {
    let state = start("a\nb\nc").update({
      effects: setAssistantLines.of([1, 3]),
    }).state;
    expect(marked(state)).toEqual([1, 3]);
    state = state.update({ effects: setAssistantLines.of([]) }).state;
    expect(marked(state)).toEqual([]);
  });

  it("skips lines the document does not have", () => {
    const state = start("a\nb").update({
      effects: setAssistantLines.of([0, 2, 5]),
    }).state;
    expect(marked(state)).toEqual([2]);
  });

  it("paints the lines on a text that arrives after them", () => {
    // The editor holds back an outside text while the user types, so the
    // lines for the new text can land on the old one first.
    const state = start("a")
      .update({ effects: setAssistantLines.of([2, 3]) })
      .state.update({ changes: { from: 0, to: 1, insert: "a\nb\nc" } }).state;
    expect(marked(state)).toEqual([2, 3]);
  });
});
