import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { messageWithCopy, toCodemirrorDiagnostics } from "./diagnostics";

describe("messageWithCopy", () => {
  /** Stubs the clipboard; `refuse` makes it reject, as without permission. */
  function stubClipboard(refuse = false) {
    const writeText = vi.fn(() =>
      refuse ? Promise.reject(new Error("denied")) : Promise.resolve(),
    );
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    return writeText;
  }

  /** The `d` of the icon's path: lucide's check is "M20 6 9 17l-5-5". */
  const drawn = (button: Element) =>
    [...button.querySelectorAll("path")].map((p) => p.getAttribute("d"));

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the message with a button to copy it", () => {
    const el = messageWithCopy("agent 'a': role 'b' references tool 'x'");
    expect(el.textContent).toBe("agent 'a': role 'b' references tool 'x'");
    expect(el.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Copy the message",
    );
  });

  it("copies the text and shows a check, then the copy icon again", async () => {
    vi.useFakeTimers();
    const writeText = stubClipboard();
    const button = messageWithCopy("the lint").querySelector("button")!;
    button.click();
    await vi.waitFor(() => expect(button.title).toBe("Copied"));
    expect(writeText).toHaveBeenCalledWith("the lint");
    expect(drawn(button)).toEqual(["M20 6 9 17l-5-5"]);
    vi.advanceTimersByTime(1200);
    expect(button.title).toBe("Copy the message");
    expect(drawn(button)).not.toContain("M20 6 9 17l-5-5");
  });

  it("says so when the clipboard refuses", async () => {
    stubClipboard(true);
    const button = messageWithCopy("the lint").querySelector("button")!;
    button.click();
    await vi.waitFor(() => expect(button.title).toBe("Copy failed"));
  });

  it("is what the editor's tooltip renders for a lint", () => {
    const state = EditorState.create({ doc: "a: 1" });
    const [d] = toCodemirrorDiagnostics(state, [
      { line: 1, role: "support", tool: null, message: "bad" },
    ]);
    const view = new EditorView({ state });
    const node = d.renderMessage?.(view) as HTMLElement;
    expect(node.textContent).toBe("support: bad");
    expect(node.querySelector("button.cm-diagnosticCopy")).not.toBeNull();
    view.destroy();
  });
});

const stateFor = (doc: string) => EditorState.create({ doc });

describe("toCodemirrorDiagnostics", () => {
  it("maps a line-anchored error onto the correct character range", () => {
    const state = stateFor("a: 1\nb: 2\nc: 3");
    const diagnostics = toCodemirrorDiagnostics(state, [
      { line: 2, role: null, tool: null, message: "bad value" },
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      severity: "error",
      message: "bad value",
      from: 5, // start of line 2 ("b")
      to: 9, // end of line 2 ("2")
    });
  });

  it("keeps a lint's severity, an error by default", () => {
    const state = stateFor("a: 1\nb: 2");
    const [warning, error] = toCodemirrorDiagnostics(state, [
      {
        line: 1,
        role: null,
        tool: null,
        message: "x",
        severity: "warning",
      },
      { line: 2, role: null, tool: null, message: "y" },
    ]);
    expect(warning.severity).toBe("warning");
    expect(error.severity).toBe("error");
  });

  it("starts the range at the code, not the indentation", () => {
    const state = stateFor("tools:\n    refund: {}");
    const [d] = toCodemirrorDiagnostics(state, [
      { line: 2, role: null, tool: null, message: "x" },
    ]);
    expect(state.sliceDoc(d.from, d.to)).toBe("refund: {}");
  });

  it("prefixes role-scoped errors with the role name", () => {
    const state = stateFor("roles:\n  support: {}\n");
    const [d] = toCodemirrorDiagnostics(state, [
      {
        line: 2,
        role: "support",
        tool: null,
        message: "must have at least one tool",
      },
    ]);
    expect(d.message).toBe("support: must have at least one tool");
  });

  it("drops errors without a line number (role-level / whole-document)", () => {
    const state = stateFor("a: 1");
    const diagnostics = toCodemirrorDiagnostics(state, [
      {
        line: null,
        role: "support",
        tool: null,
        message: "role not referenced",
      },
      { line: null, role: null, tool: null, message: "missing default_policy" },
    ]);
    expect(diagnostics).toEqual([]);
  });

  it("clamps a line number past the doc end to the last line", () => {
    // Validator may report a line that no longer exists if the user typed
    // since — clamp instead of throwing on `doc.line(out_of_range)`. No
    // trailing newline here so `doc.lines === 1` and the clamp lands on
    // a non-empty line we can assert range-of-text on.
    const state = stateFor("only one line");
    const [d] = toCodemirrorDiagnostics(state, [
      { line: 99, role: null, tool: null, message: "phantom" },
    ]);
    expect(d.from).toBe(0);
    expect(d.to).toBe("only one line".length);
  });

  it("ignores errors with line=0 (1-indexed lines per server contract)", () => {
    const state = stateFor("a: 1\n");
    const diagnostics = toCodemirrorDiagnostics(state, [
      { line: 0, role: null, tool: null, message: "should not happen" },
    ]);
    expect(diagnostics).toEqual([]);
  });
});
