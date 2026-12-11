/**
 * Smoke tests for the policy editor wrapper. CodeMirror's own test suite
 * covers the edit lifecycle; here we only verify the wiring around it
 * (initial value renders, lint gutter is mounted, readOnly is honored).
 *
 * We avoid driving the contenteditable surface via DOM events — that's
 * fragile under jsdom because CodeMirror relies on browser composition
 * APIs that jsdom only partially implements. The onChange forwarding
 * is a one-line passthrough to `<CodeMirror onChange={onChange} />`,
 * which @uiw/react-codemirror tests on its own.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

import { importFacts } from "@/lib/imports";

import { PolicyEditor } from "./PolicyEditor";

describe("PolicyEditor", () => {
  it("renders the initial value into the editor surface", () => {
    const { container } = render(
      <PolicyEditor value={"version: 1\nroles: {}"} onChange={() => {}} />,
    );
    // CodeMirror tokenises into spans inside `.cm-content`. We don't care
    // about the exact DOM shape — only that the text reaches the document.
    expect(container.textContent).toContain("version: 1");
    expect(container.textContent).toContain("roles: {}");
  });

  it("shows diagnostics known from its first render", () => {
    // Opening the page again: the lints come from the cache, already there
    // when the editor mounts, before its view exists.
    const { container } = render(
      <PolicyEditor
        value={"a: 1\n"}
        onChange={() => {}}
        diagnostics={[{ line: 1, role: null, tool: null, message: "bad" }]}
      />,
    );
    expect(container.querySelector(".cm-lintRange")).not.toBeNull();
    expect(container.querySelector(".cm-lint-marker")).not.toBeNull();
  });

  it("keeps the diagnostics' underline when the wrapper reconfigures", () => {
    // @uiw/react-codemirror reconfigures the editor whenever a prop such as
    // `onChange` changes identity, which the page's does on every render. A
    // lint state added on the fly by `setDiagnostics` was dropped by that,
    // so the underline vanished a moment after it showed.
    const diagnostics = [{ line: 1, role: null, tool: null, message: "bad" }];
    // Mounted first, the lints arriving after, as from the server.
    const { container, rerender } = render(
      <PolicyEditor value={"a: 1\n"} onChange={() => {}} />,
    );
    rerender(
      <PolicyEditor
        value={"a: 1\n"}
        onChange={() => {}}
        diagnostics={diagnostics}
      />,
    );
    expect(container.querySelector(".cm-lintRange")).not.toBeNull();
    // The page renders again: a new `onChange`, the same lints.
    rerender(
      <PolicyEditor
        value={"a: 1\n"}
        onChange={() => {}}
        diagnostics={diagnostics}
      />,
    );
    expect(container.querySelector(".cm-lintRange")).not.toBeNull();
  });

  it("renders the lint gutter so diagnostics have somewhere to anchor", () => {
    const { container } = render(
      <PolicyEditor
        value={"a: 1\n"}
        onChange={() => {}}
        diagnostics={[{ line: 1, role: null, tool: null, message: "bad" }]}
      />,
    );
    // `.cm-gutter-lint` is the gutter class that `lintGutter()` adds.
    expect(container.querySelector(".cm-gutter-lint")).not.toBeNull();
  });

  it("respects readOnly by exposing aria-readonly on the editor", () => {
    const { container } = render(
      <PolicyEditor value="a: 1" onChange={() => {}} readOnly />,
    );
    expect(container.querySelector('[aria-readonly="true"]')).not.toBeNull();
  });

  it("paints the assistant's lines and clears them when they go", () => {
    const lines = (c: HTMLElement) =>
      [...c.querySelectorAll(".cm-line")].map((l) =>
        l.classList.contains("cm-assistant-line"),
      );
    const { container, rerender } = render(
      <PolicyEditor
        value={"a\nb\nc"}
        onChange={() => {}}
        assistantLines={[2]}
      />,
    );
    expect(lines(container)).toEqual([false, true, false]);
    rerender(
      <PolicyEditor
        value={"a\nb\nc"}
        onChange={() => {}}
        assistantLines={null}
      />,
    );
    expect(lines(container)).toEqual([false, false, false]);
  });

  describe("import links", () => {
    const doc = "import: [caps/a.yaml]\n";

    it("are plain text without a file to resolve from and an opener", () => {
      const { container } = render(
        <PolicyEditor value={doc} onChange={() => {}} />,
      );
      expect(container.querySelector(".cm-import-link")).toBeNull();
      expect(container.querySelector(".cm-import-error")).toBeNull();
    });

    it("link an import to a file it is told about", () => {
      const { container } = render(
        <PolicyEditor
          value={doc}
          onChange={() => {}}
          importFrom="policy.yaml"
          importFiles={new Map([["caps/a.yaml", importFacts("tools: {}\n")]])}
          onOpenImport={() => {}}
        />,
      );
      expect(container.querySelector(".cm-import-link")?.textContent).toBe(
        "caps/a.yaml",
      );
    });

    it("know of no file when told of none", () => {
      const { container } = render(
        <PolicyEditor
          value={doc}
          onChange={() => {}}
          importFrom="policy.yaml"
          onOpenImport={() => {}}
        />,
      );
      expect(container.querySelector(".cm-import-error")).not.toBeNull();
      // Its reason is a lint: a red underline and a gutter dot.
      expect(container.querySelector(".cm-lintRange-error")?.textContent).toBe(
        "caps/a.yaml",
      );
      expect(container.querySelector(".cm-lint-marker-error")).not.toBeNull();
    });

    it("lint a refused import along with the server's lints", () => {
      const { container } = render(
        <PolicyEditor
          value={`${doc}tools:\n  t: {}\n`}
          onChange={() => {}}
          importFrom="policy.yaml"
          onOpenImport={() => {}}
          diagnostics={[
            {
              role: null,
              tool: "t",
              line: 3,
              message: "unknown tool t",
              severity: "warning",
            },
          ]}
        />,
      );
      expect(container.querySelector(".cm-lintRange-error")).not.toBeNull();
      expect(container.querySelector(".cm-lintRange-warning")).not.toBeNull();
    });

    it("keep the import marks, and the editor, when marking a server lint throws", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const broken = { role: null, tool: null, line: 1 } as {
        role: null;
        tool: null;
        line: number;
        message: string;
      };
      Object.defineProperty(broken, "message", {
        get() {
          throw new Error("a shape it doesn't expect");
        },
      });
      const { container } = render(
        <PolicyEditor
          value={doc}
          onChange={() => {}}
          importFrom="policy.yaml"
          onOpenImport={() => {}}
          diagnostics={[broken]}
        />,
      );
      expect(container.querySelector(".cm-editor")).not.toBeNull();
      expect(container.querySelector(".cm-lintRange-error")?.textContent).toBe(
        "caps/a.yaml",
      );
      expect(console.error).toHaveBeenCalled();
      vi.restoreAllMocks();
    });
  });
});
