/**
 * The policy editor survives its inferred marks failing: when the import
 * lints throw, the server's lints are still marked, and nothing unmounts.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

import { PolicyEditor } from "./PolicyEditor";

vi.mock("./importLinks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./importLinks")>()),
  importDiagnostics: () => {
    throw new Error("a shape it doesn't expect");
  },
}));

describe("PolicyEditor when the import lints throw", () => {
  it("still marks the server's lints", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(
      <PolicyEditor
        value={"import: [caps/a.yaml]\ntools:\n  t: {}\n"}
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
    expect(container.querySelector(".cm-lintRange-warning")).not.toBeNull();
    expect(container.querySelector(".cm-lintRange-error")).toBeNull();
    expect(console.error).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
