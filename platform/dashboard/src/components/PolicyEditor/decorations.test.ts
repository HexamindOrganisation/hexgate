import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { policySyntaxDecorations } from "./decorations";

/**
 * Build a real EditorView, run the ViewPlugin, return the ranges it
 * decorated as `[from, to, class]` tuples. Tests the decoration set the
 * plugin produces, not how CodeMirror paints it.
 */
function decoratedRanges(doc: string): Array<[number, number, string]> {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [policySyntaxDecorations],
    }),
  });
  const plugin = view.plugin(policySyntaxDecorations);
  const out: Array<[number, number, string]> = [];
  const cursor = plugin?.decorations?.iter();
  while (cursor?.value) {
    const cls = (cursor.value.spec as { class?: string }).class ?? "";
    out.push([cursor.from, cursor.to, cls]);
    cursor.next();
  }
  view.destroy();
  return out;
}

const classesIn = (doc: string) => decoratedRanges(doc).map((r) => r[2]);

describe("policySyntaxDecorations", () => {
  it("happy path: marks each mode value with its outcome class", () => {
    const doc = "default_policy:\n  mode: deny\n";
    const deny = decoratedRanges(doc).find((r) => r[2] === "cm-pol-deny");
    expect(deny && doc.slice(deny[0], deny[1])).toBe("deny");
  });

  it("when a mode sits in a list item or a flow map then it is still marked", () => {
    expect(classesIn("- mode: allow\n")).toContain("cm-pol-allow");
    expect(classesIn("{ mode: approval_required }\n")).toContain("cm-pol-appr");
  });

  it("when a value is quoted then it is not a mode and gets the string class", () => {
    const classes = classesIn('description: "allow refunds"\n');
    expect(classes).not.toContain("cm-pol-allow");
    expect(classes).toContain("cm-pol-str");
  });

  it("when a quoted mode is used then it gets the outcome class", () => {
    expect(classesIn('mode: "deny"\n')).toContain("cm-pol-deny");
  });

  it("when a quoted inherits role is used then it gets the role class", () => {
    expect(classesIn('inherits: ["operator"]\n')).toContain(
      "cm-pol-role-operator",
    );
  });

  it("when a whole constraint is quoted then its namespace gets the namespace class", () => {
    const classes = classesIn('constraints:\n  - "args.replicas <= 10"\n');
    expect(classes).toContain("cm-pol-ns-args");
    expect(classes).not.toContain("cm-pol-str");
  });
});
