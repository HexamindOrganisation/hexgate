import { describe, expect, it } from "vitest";

import {
  composeAgentNames,
  importFacts,
  importersOf,
  referencesImport,
  resolveImportPath,
  rewriteImportPath,
  splitImportRef,
} from "./imports";

describe("splitImportRef", () => {
  it("splits an export name off at the first #", () => {
    expect(splitImportRef("caps.yaml#refunds")).toEqual({
      path: "caps.yaml",
      name: "refunds",
    });
    expect(splitImportRef("caps.yaml")).toEqual({
      path: "caps.yaml",
      name: null,
    });
    // Nothing after # is the whole file, as in the SDK.
    expect(splitImportRef("caps.yaml#")).toEqual({
      path: "caps.yaml",
      name: null,
    });
  });
});

describe("importFacts", () => {
  it("reads a leaf file's exports, imports and boundaries", () => {
    expect(
      importFacts(
        "tools: {}\nimport: [a.yaml]\nexport:\n  support: {import: [b.yaml]}\n  billing:\n    boundary: {tools: {}}\n",
      ),
    ).toEqual({
      boundary: false,
      imports: ["a.yaml"],
      leaf: true,
      agentLevel: null,
      exports: ["billing", "support"],
      exportScopes: {
        support: { boundary: false, imports: ["b.yaml"] },
        billing: { boundary: true, imports: [] },
      },
    });
  });

  it("says a file declaring agents is not a leaf", () => {
    expect(importFacts("agents:\n  bot: {}\n").leaf).toBe(false);
  });

  it("notes the blocks the SDK refuses to import, as the SDK reads them", () => {
    expect(importFacts("boundary: {tools: {}}\n").boundary).toBe(true);
    expect(importFacts("guards:\n  pii: {enabled: true}\n").agentLevel).toBe(
      "guards",
    );
    expect(importFacts("usage: {on_unavailable: deny}\n").agentLevel).toBe(
      "usage",
    );
    // Left empty, they declare nothing.
    expect(importFacts("boundary:\nguards: {}\nusage:\n")).toMatchObject({
      boundary: false,
      agentLevel: null,
    });
  });

  it("knows nothing of the exports of a file that doesn't parse", () => {
    expect(importFacts("tools: [\n")).toMatchObject({
      leaf: true,
      exports: null,
    });
    expect(importFacts("")).toMatchObject({ leaf: true, exports: [] });
  });

  it("reads each content once", () => {
    const text = "tools: {}\nexport:\n  once: {}\n";
    expect(importFacts(text)).toBe(importFacts(text));
  });

  it("forgets the oldest content past 500, and reads it again", () => {
    const first = importFacts("tools: {}\nexport:\n  oldest: {}\n");
    for (let i = 0; i < 500; i++) importFacts(`tools: {}\n# ${i}\n`);
    const again = importFacts("tools: {}\nexport:\n  oldest: {}\n");
    expect(again).not.toBe(first);
    expect(again).toEqual(first);
  });

  it("reads an export that isn't a map as bringing nothing", () => {
    expect(importFacts("export:\n  odd: 3\n").exportScopes).toEqual({
      odd: { boundary: false, imports: [] },
    });
  });
});

const ENTRY = `agents:
  support_bot:
    roles:
      default: { import: [ caps/read_only.yaml ] }
      billing:
        import:
          [ caps/read_only.yaml, caps/payments.yaml ]
  billing_bot:
    roles:
      billing: { import: [ caps/payments.yaml ] }
`;

describe("referencesImport", () => {
  it("detects a path used in an import list", () => {
    expect(referencesImport(ENTRY, "caps/payments.yaml")).toBe(true);
  });

  it("is false when the path is absent", () => {
    expect(referencesImport(ENTRY, "caps/missing.yaml")).toBe(false);
  });

  it("does not match a path that is a prefix of a longer one", () => {
    // "caps/read_only" must not match inside "caps/read_only.yaml".
    expect(referencesImport(ENTRY, "caps/read_only")).toBe(false);
  });

  it("ignores a path only mentioned outside an import list", () => {
    // A comment/description referencing the path is not an import.
    const src =
      "tools:\n  x: { mode: allow }  # see caps/refunds.yaml for the cap\n";
    expect(referencesImport(src, "caps/refunds.yaml")).toBe(false);
  });

  it("falls back to a token scan when the file does not parse", () => {
    const broken = "import: [ caps/refunds.yaml ]\n\t: : bad yaml";
    expect(referencesImport(broken, "caps/refunds.yaml")).toBe(true);
  });
});

describe("composeAgentNames", () => {
  it("returns the entry's declared agents, sorted", () => {
    expect(composeAgentNames(ENTRY)).toEqual(["billing_bot", "support_bot"]);
  });

  it("returns [] for a top-level-only policy (no agents block)", () => {
    expect(composeAgentNames("tools:\n  x: { mode: allow }\n")).toEqual([]);
  });

  it("returns [] when the file does not parse", () => {
    expect(composeAgentNames("agents:\n\t: : bad yaml")).toEqual([]);
  });
});

describe("rewriteImportPath", () => {
  it("rewrites every occurrence, inline and multiline", () => {
    const out = rewriteImportPath(
      ENTRY,
      "caps/read_only.yaml",
      "shared/read_only.yaml",
    );
    expect(out).toContain("shared/read_only.yaml");
    expect(out).not.toContain("caps/read_only.yaml");
    // The untouched sibling import is preserved.
    expect(out).toContain("caps/payments.yaml");
  });

  it("leaves a longer path that merely contains the old one intact", () => {
    const src = "import: [ caps/read_only.yaml, caps/read_only.yaml.bak ]";
    const out = rewriteImportPath(src, "caps/read_only.yaml", "x.yaml");
    expect(out).toBe("import: [ x.yaml, caps/read_only.yaml.bak ]");
  });

  it("is a no-op when the path is not present", () => {
    expect(rewriteImportPath(ENTRY, "nope.yaml", "x.yaml")).toBe(ENTRY);
  });
});

describe("resolveImportPath", () => {
  it("resolves from the importing file's directory", () => {
    expect(resolveImportPath("policy.yaml", "caps/read.yaml")).toBe(
      "caps/read.yaml",
    );
    expect(resolveImportPath("caps/refund.yaml", "read.yaml")).toBe(
      "caps/read.yaml",
    );
  });

  it("folds . and ..", () => {
    expect(resolveImportPath("caps/a.yaml", "./b.yaml")).toBe("caps/b.yaml");
    expect(resolveImportPath("caps/a.yaml", "../shared/b.yaml")).toBe(
      "shared/b.yaml",
    );
  });

  it("refuses a path the SDK refuses", () => {
    expect(resolveImportPath("policy.yaml", "/etc/b.yaml")).toBeNull();
    expect(resolveImportPath("policy.yaml", "../b.yaml")).toBeNull();
    expect(resolveImportPath("caps/a.yaml", "../../b.yaml")).toBeNull();
    // Nothing left once folded: the project root itself, no file.
    expect(resolveImportPath("policy.yaml", ".")).toBeNull();
  });
});

describe("importersOf", () => {
  it("maps each imported file to the files importing it, as the SDK resolves them", () => {
    const by = importersOf([
      {
        name: "policy.yaml",
        content:
          "agents:\n  bot:\n    roles:\n      a:\n        import: [caps/read.yaml, caps/pay.yaml#refunds]\n",
      },
      // Relative to the importing file's folder; itself ignored.
      { name: "caps/pay.yaml", content: "import: [read.yaml, pay.yaml]\n" },
      { name: "caps/read.yaml", content: "tools: {}\n" },
      // Unparseable: imports nothing here.
      { name: "broken.yaml", content: "import: [caps/read.yaml\n" },
    ]);
    expect(by.get("caps/read.yaml")).toEqual(["caps/pay.yaml", "policy.yaml"]);
    expect(by.get("caps/pay.yaml")).toEqual(["policy.yaml"]);
    expect(by.has("policy.yaml")).toBe(false);
  });
});
