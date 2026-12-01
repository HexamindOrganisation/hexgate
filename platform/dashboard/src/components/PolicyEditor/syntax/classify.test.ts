import { describe, expect, it } from "vitest";

import { classifyYaml } from "./classify";

/** The text and class of every span, in document order. */
function tokens(doc: string): Array<[string, string]> {
  return classifyYaml(doc).map((s) => [doc.slice(s.from, s.to), s.cls]);
}

describe("classifyYaml", () => {
  it("happy path: sections, structural keys, tools and modes", () => {
    const doc = [
      "version: 1",
      "boundary:",
      "  tools:",
      "    get_pod_logs: {}",
      "    delete_namespace:",
      "      mode: deny",
      "",
    ].join("\n");
    expect(tokens(doc)).toEqual([
      ["version", "sec"],
      ["boundary", "sec"],
      ["tools", "key"],
      ["get_pod_logs", "tool"],
      ["delete_namespace", "tool"],
      ["mode", "key"],
      ["deny", "deny"],
    ]);
  });

  it("when a mode is a list item or a flow map then it is tagged", () => {
    expect(tokens("- mode: allow\n")).toContainEqual(["allow", "allow"]);
    expect(tokens("{ mode: approval_required }\n")).toContainEqual([
      "approval_required",
      "appr",
    ]);
  });

  it("when a mode is an unknown word then it gets no mode class", () => {
    expect(tokens("  mode: maybe\n")).not.toContainEqual(["maybe", "allow"]);
    expect(tokens("  mode: maybe\n").map((t) => t[1])).toEqual(["key"]);
  });

  it("happy path: role names are coloured under roles and inherits", () => {
    const doc = [
      "roles:",
      "  viewer:",
      "    import: [caps/read_logs.yaml]",
      "  support:",
      "    inherits: [viewer]",
      "",
    ].join("\n");
    const result = tokens(doc);
    expect(result).toContainEqual(["viewer", "role-viewer"]);
    expect(result).toContainEqual([
      "support",
      expect.stringMatching(/^role-slot-/),
    ]);
    expect(result).toContainEqual(["caps/read_logs.yaml", "str"]);
  });

  it("when a constraint has namespaces and strings then they are sub-lexed", () => {
    const doc = [
      "constraints:",
      '  - args.namespace in ["staging", "dev"]',
      "  - >-",
      "    run.elapsed_seconds < 600",
      '    and ctx.incident_id != ""',
      "  - consts.max_replicas > 1",
      "",
    ].join("\n");
    const result = tokens(doc);
    expect(result).toContainEqual(["args.namespace", "ns-args"]);
    expect(result).toContainEqual(['"staging"', "str"]);
    expect(result).toContainEqual(["run.elapsed_seconds", "ns-run"]);
    expect(result).toContainEqual(["ctx.incident_id", "ns-ctx"]);
    expect(result.some((t) => t[0].startsWith("consts"))).toBe(false);
  });

  it("when a comment is present then it is tagged as a comment", () => {
    expect(tokens("# note\n")).toEqual([["# note", "com"]]);
  });

  it("when a mode is quoted then it is still tagged as that mode", () => {
    expect(tokens('mode: "deny"\n')).toContainEqual(['"deny"', "deny"]);
    expect(tokens("mode: 'approval_required'\n")).toContainEqual([
      "'approval_required'",
      "appr",
    ]);
  });

  it("when an inherits entry is quoted then it takes its role colour", () => {
    expect(tokens('inherits: ["operator"]\n')).toContainEqual([
      '"operator"',
      "role-operator",
    ]);
  });

  it("when a whole constraint is quoted then its namespaces are still coloured", () => {
    const result = tokens('constraints:\n  - "args.replicas <= 10"\n');
    expect(result).toContainEqual(["args.replicas", "ns-args"]);
    expect(result.some((t) => t[1] === "str")).toBe(false);
  });
});
