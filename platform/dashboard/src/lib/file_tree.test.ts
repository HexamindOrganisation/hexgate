/**
 * Pure tests for the compose file-tree builder + lint line anchoring. These
 * back the left pane (flat file names rendered as a filesystem) and the inline
 * gutter markers, so they're worth pinning without a DOM.
 */

import { describe, expect, it, vi } from "vitest";

import type { PolicyFileRead, PolicyLint } from "./api";
import { baseName, buildFileTree, lintToLine } from "./file_tree";

function file(name: string): PolicyFileRead {
  return {
    name,
    content: "",
    content_hash: "h",
    text_hash: "t",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

describe("buildFileTree", () => {
  it("returns an empty tree for no files", () => {
    expect(buildFileTree([])).toEqual([]);
  });

  it("pins the entry file first at the root", () => {
    const tree = buildFileTree([file("aaa.yaml"), file("policy.yaml")]);
    expect(tree[0]).toMatchObject({ type: "file", full: "policy.yaml" });
  });

  it("nests slash-separated names into folders", () => {
    const tree = buildFileTree([
      file("policy.yaml"),
      file("caps/refunds.yaml"),
    ]);
    const folder = tree.find((n) => n.type === "folder");
    expect(folder).toMatchObject({
      type: "folder",
      name: "caps",
      prefix: "caps",
    });
    expect(folder?.type === "folder" && folder.children[0]).toMatchObject({
      type: "file",
      name: "refunds.yaml",
      full: "caps/refunds.yaml",
    });
  });

  it("sorts folders before files and each group alphabetically", () => {
    const tree = buildFileTree([
      file("zeta.yaml"),
      file("alpha.yaml"),
      file("caps/x.yaml"),
    ]);
    expect(tree.map((n) => (n.type === "folder" ? n.name : n.full))).toEqual([
      "caps",
      "alpha.yaml",
      "zeta.yaml",
    ]);
  });
});

describe("baseName", () => {
  it("returns the last path segment", () => {
    expect(baseName("caps/refunds.yaml")).toBe("refunds.yaml");
    expect(baseName("policy.yaml")).toBe("policy.yaml");
  });
});

describe("lintToLine", () => {
  const content =
    "tools:\n  refund: { mode: allow }\n  view: { mode: allow }\n";

  it("anchors a tool-scoped lint to its indented key line", () => {
    const lint = { tool: "view" } as PolicyLint;
    expect(lintToLine(content, lint)).toBe(3);
  });

  it("returns null for a lint with no tool", () => {
    expect(lintToLine(content, { tool: null } as PolicyLint)).toBeNull();
  });

  it("leaves a lint unanchored when placing it throws, instead of throwing", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const lint = { tool: "view" } as PolicyLint;
    Object.defineProperty(lint, "agent", {
      get() {
        throw new Error("a shape it doesn't expect");
      },
    });
    expect(lintToLine(content, lint)).toBeNull();
    expect(console.error).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("takes the server's line when it gives one", () => {
    const lint = { tool: "view", line: 1 } as PolicyLint;
    expect(lintToLine(content, lint)).toBe(1);
  });

  describe("a composition error", () => {
    const entry = [
      "version: 1", //                                  1
      "agents:", //                                     2
      "  support_bot:", //                              3
      "    roles:", //                                  4
      "      import:", //                               5
      "      support:", //                              6
      "        import: [caps/refunds.yaml, base.yaml]", // 7
      "",
    ].join("\n");
    const linkError = (message: string) =>
      ({ code: "link-error", tool: null, message }) as PolicyLint;

    it("points at the key a schema error names", () => {
      const lint = linkError(
        "policy.yaml: 1 validation error for Entry\nagents.support_bot.roles.import\n  Input should be a valid dictionary [type=model_type]",
      );
      expect(lintToLine(entry, lint)).toBe(5);
    });

    it("points at the deepest parent there is, a list index stopping the walk", () => {
      const lint = linkError(
        "policy.yaml: 2 validation errors for Entry\nagents.support_bot.roles.support.import.0\n  Input should be a valid string",
      );
      expect(lintToLine(entry, lint)).toBe(7);
      const missing = linkError(
        "policy.yaml: 1 validation error for Entry\nagents.support_bot.nope\n  Extra inputs are not permitted",
      );
      expect(lintToLine(entry, missing)).toBe(3);
      const nowhere = linkError(
        "policy.yaml: 1 validation error for Entry\nnope.x\n  Extra inputs are not permitted",
      );
      expect(lintToLine(entry, nowhere)).toBeNull();
    });

    it("reads a key holding a space, and falls back to its parent's line", () => {
      const flow = [
        "agents:", //                                   1
        "  bot:", //                                    2
        "    roles:", //                                3
        "      support:", //                            4
        "        tools:", //                            5
        "          read_file: { mode allow }", //       6
        "",
      ].join("\n");
      const lint = linkError(
        "policy.yaml: 1 validation error for Entry\nagents.bot.roles.support.tools.read_file.mode allow\n  Extra inputs are not permitted [type=extra_forbidden]",
      );
      expect(lintToLine(flow, lint)).toBe(6);
    });

    it("points at the import entry it can't import", () => {
      const lint = linkError(
        "policy.yaml: cannot import 'caps/refunds.yaml': caps/refunds.yaml",
      );
      expect(lintToLine(entry, lint)).toBe(7);
      // Another entry of the same list.
      expect(
        lintToLine(
          entry,
          linkError("policy.yaml: cannot import 'base.yaml': x"),
        ),
      ).toBe(7);
      expect(
        lintToLine(
          entry,
          linkError("policy.yaml: cannot import 'gone.yaml': x"),
        ),
      ).toBeNull();
    });

    it("stays unanchored when its message names nothing to find", () => {
      expect(lintToLine(entry, linkError("policy.yaml: cycle"))).toBeNull();
    });
  });

  describe("a lint naming an agent", () => {
    const entry = [
      "boundary:", //                                   1
      "  tools:", //                                    2
      "    refund_small: {}", //                        3
      "agents:", //                                     4
      "  support_bot:", //                              5
      "    roles:", //                                  6
      "      tier1:", //                                7
      "        tools:", //                              8
      "          refund_small: {}", //                  9
      "      billing:", //                             10
      "        import: [caps/refund.yaml#small]", //   11
      "      flow: { import: [caps/a.yaml] }", //       12
      "  admin_bot:", //                               13
      "    tools: { whoami: {} }", //                  14
    ].join("\n");
    const lint = (fields: Partial<PolicyLint>) =>
      ({
        code: "unknown-tool",
        tool: null,
        role: null,
        ...fields,
      }) as PolicyLint;

    it("points at the tool in its role, not the first line naming it", () => {
      expect(
        lintToLine(
          entry,
          lint({ agent: "support_bot", role: "tier1", tool: "refund_small" }),
        ),
      ).toBe(9);
    });

    it("points at the role's import when the tool came through one", () => {
      expect(
        lintToLine(
          entry,
          lint({ agent: "support_bot", role: "billing", tool: "refund_small" }),
        ),
      ).toBe(11);
      // A one-line role: its key line holds the import.
      expect(
        lintToLine(
          entry,
          lint({ agent: "support_bot", role: "flow", tool: "x" }),
        ),
      ).toBe(12);
    });

    it("points into the agent's block when the role isn't written", () => {
      expect(
        lintToLine(
          entry,
          lint({ agent: "admin_bot", role: "default", tool: "x" }),
        ),
      ).toBe(13);
    });

    it("points an unknown agent at its key", () => {
      expect(
        lintToLine(
          entry,
          lint({ code: "unknown-agent", agent: "admin_bot", role: "r" }),
        ),
      ).toBe(13);
    });

    it("falls back to the tool's first line for an agent with no block", () => {
      expect(
        lintToLine(entry, lint({ agent: "ghost_bot", tool: "refund_small" })),
      ).toBe(3);
    });

    it("points into the agent's block for a lint naming no role", () => {
      expect(
        lintToLine(entry, lint({ agent: "admin_bot", tool: "whoami" })),
      ).toBe(14);
    });

    it("finds no agent under an empty agents block", () => {
      expect(
        lintToLine(
          "agents:\n",
          lint({ code: "unknown-agent", agent: "admin_bot" }),
        ),
      ).toBeNull();
    });

    it("is unanchored when the tool is nowhere", () => {
      expect(lintToLine(entry, lint({ tool: "nowhere" }))).toBeNull();
    });
  });
});
