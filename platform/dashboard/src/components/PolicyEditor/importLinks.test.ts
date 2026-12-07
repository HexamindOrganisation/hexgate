import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  CompletionContext,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";

import type { ImportFacts } from "@/lib/imports";
import {
  importCompletions,
  importItemAt,
  importLinks,
  importRefs,
  importTarget,
  listSiblings,
  setImportContext,
} from "./importLinks";

/** `text` with `|` marking the cursor: the text, and the cursor's offset. */
function at(marked: string): [string, number] {
  return [marked.replace("|", ""), marked.indexOf("|")];
}

const LEAF: ImportFacts = { leaf: true, exports: [] };

/** A project: the entry, two leaf caps (one with exports), a nested leaf,
 * and a file declaring agents. */
const FILES = new Map<string, ImportFacts>([
  ["policy.yaml", { leaf: false, exports: [] }],
  ["caps/read.yaml", LEAF],
  ["caps/refund.yaml", { leaf: true, exports: ["billing", "support"] }],
  ["caps/deep/net.yaml", LEAF],
  ["shared/base.yaml", LEAF],
  ["teams/ops.yaml", { leaf: false, exports: [] }],
]);

describe("importItemAt", () => {
  it("finds the entry typed in a flow list", () => {
    expect(importItemAt(...at("import: [|"))).toEqual({ from: 9, typed: "" });
    expect(importItemAt(...at("import: [a.yaml, ca|"))).toEqual({
      from: 17,
      typed: "ca",
    });
    expect(importItemAt(...at('  import: ["ca|'))).toEqual({
      from: 12,
      typed: "ca",
    });
    expect(importItemAt(...at("import: [caps/refund.yaml#bi|"))).toEqual({
      from: 9,
      typed: "caps/refund.yaml#bi",
    });
  });

  it("finds the entry typed in a block list under import", () => {
    const [text, pos] = at(
      "roles:\n  r:\n    import:\n      - a.yaml\n      - ca|",
    );
    expect(importItemAt(text, pos)).toEqual({ from: pos - 2, typed: "ca" });
    expect(importItemAt(...at("import:\n- |"))).toEqual({
      from: 10,
      typed: "",
    });
  });

  it("stays out of other lists and keys", () => {
    expect(importItemAt(...at("tools: [ca|"))).toBeNull();
    expect(importItemAt(...at("roles:\n  - ca|"))).toBeNull();
    expect(importItemAt(...at("import:\n  deep:\n    - ca|"))).toBeNull();
    expect(importItemAt(...at("description: ca|"))).toBeNull();
  });

  it("is no entry for an item with nothing above it", () => {
    expect(importItemAt(...at("  - ca|"))).toBeNull();
  });
});

describe("importRefs", () => {
  const ENTRY = `import: [caps/a.yaml, "caps/b.yaml#x"]
description: caps/a.yaml
agents:
  bot:
    roles:
      r:
        import:
          - caps/c.yaml
          - './d.yaml'
`;

  it("finds every entry of flow and block lists, quotes left out", () => {
    const refs = importRefs(ENTRY);
    expect(refs.map((r) => r.ref)).toEqual([
      "caps/a.yaml",
      "caps/b.yaml#x",
      "caps/c.yaml",
      "./d.yaml",
    ]);
    for (const r of refs) expect(ENTRY.slice(r.from, r.to)).toBe(r.ref);
  });

  it("ignores a path outside an import list", () => {
    expect(importRefs("description: caps/a.yaml\n")).toEqual([]);
  });

  it("returns what it can of a broken document", () => {
    expect(() => importRefs("import: [caps/a.yaml\n  : :")).not.toThrow();
  });
});

describe("listSiblings", () => {
  it("lists the other entries of the list the cursor is in", () => {
    const [text, pos] = at("import: [a.yaml, b.yaml, |]\nother: [c.yaml]");
    expect(listSiblings(text, pos)).toEqual(["a.yaml", "b.yaml"]);
  });

  it("leaves out the entry being typed", () => {
    const [text, pos] = at("import:\n  - a.yaml\n  - b.ya|");
    expect(listSiblings(text, pos)).toEqual(["a.yaml"]);
  });

  it("finds none outside a list", () => {
    expect(listSiblings(...at("version: 1|\n"))).toEqual([]);
  });
});

describe("importTarget", () => {
  const ctx = { file: "caps/read.yaml", files: FILES };

  it("leads to a file of the project, relative to the open file", () => {
    expect(importTarget(ctx, "refund.yaml")).toEqual({
      path: "caps/refund.yaml",
      problem: null,
    });
  });

  it("takes an export of the file after #", () => {
    expect(importTarget(ctx, "refund.yaml#billing")).toEqual({
      path: "caps/refund.yaml",
      problem: null,
    });
    expect(importTarget(ctx, "refund.yaml#nope")).toEqual({
      path: "caps/refund.yaml",
      problem: "caps/refund.yaml has no export named nope",
    });
  });

  it("says what the SDK would refuse", () => {
    expect(importTarget(ctx, "missing.yaml").problem).toBe(
      "No file at caps/missing.yaml",
    );
    expect(importTarget(ctx, "../../x.yaml")).toEqual({
      path: null,
      problem: "This path leaves the project",
    });
    expect(importTarget(ctx, "../policy.yaml")).toEqual({
      path: "policy.yaml",
      problem: "The entry file can't be imported",
    });
    expect(importTarget(ctx, "../teams/ops.yaml").problem).toBe(
      "teams/ops.yaml declares agents:, and only leaf files can be imported",
    );
  });
});

describe("importCompletions", () => {
  function complete(marked: string, file = "policy.yaml") {
    const [doc, pos] = at(marked);
    const state = EditorState.create({ doc, extensions: importLinks });
    const ready = state.update({
      effects: setImportContext.of({ file, files: FILES, open: () => {} }),
    }).state;
    return importCompletions(new CompletionContext(ready, pos, false));
  }
  const labels = (marked: string, file?: string) =>
    complete(marked, file)?.options.map((o) => o.label);

  it("offers the top level first: folders, then leaf files", () => {
    // policy.yaml is the entry, teams/ holds only a file declaring agents.
    expect(labels("import: [|")).toEqual(["caps/", "shared/"]);
  });

  it("offers the level a folder opens, with its subfolders", () => {
    expect(labels("import: [caps/|")).toEqual([
      "caps/deep/",
      "caps/read.yaml",
      "caps/refund.yaml",
    ]);
    expect(complete("import: [caps/|")?.from).toBe(9);
  });

  it("offers ../ from a subfolder, and the open file never", () => {
    expect(labels("import: [|", "caps/read.yaml")).toEqual([
      "../",
      "deep/",
      "refund.yaml",
    ]);
    expect(labels("import: [../|", "caps/read.yaml")).toEqual([
      "../caps/",
      "../shared/",
    ]);
  });

  it("leaves out a file the list already imports whole", () => {
    expect(labels("import: [caps/read.yaml, caps/|]")).toEqual([
      "caps/deep/",
      "caps/refund.yaml",
    ]);
    // An export of it is not the whole file.
    expect(labels("import: [caps/read.yaml#x, caps/|]")).toContain(
      "caps/read.yaml",
    );
  });

  it("shows a file's exports beside it", () => {
    const refund = complete("import: [caps/|")?.options.find(
      (o) => o.label === "caps/refund.yaml",
    );
    expect(refund?.detail).toBe("#billing #support");
  });

  it("offers the file's exports after #, those taken left out", () => {
    expect(labels("import: [caps/refund.yaml#|")).toEqual([
      "billing",
      "support",
    ]);
    expect(complete("import: [caps/refund.yaml#|")?.from).toBe(26);
    expect(
      labels("import: [caps/refund.yaml#billing, caps/refund.yaml#|]"),
    ).toEqual(["support"]);
  });

  it("offers nothing outside an import list or above the project", () => {
    expect(complete("tools: [|")).toBeNull();
    expect(complete("import: [../|")).toBeNull();
  });

  it("offers no export of a file it can't import", () => {
    // The entry file, a file declaring agents, a path above the project.
    expect(complete("import: [policy.yaml#|", "caps/read.yaml")).toBeNull();
    expect(complete("import: [teams/ops.yaml#|")).toBeNull();
    expect(complete("import: [../x.yaml#|")).toBeNull();
    // The open file itself: importing it would be a cycle.
    expect(complete("import: [read.yaml#|", "caps/read.yaml")).toBeNull();
  });

  it("offers nothing before it knows the open file", () => {
    const [doc, pos] = at("import: [|");
    const state = EditorState.create({ doc, extensions: importLinks });
    expect(
      importCompletions(new CompletionContext(state, pos, false)),
    ).toBeNull();
  });

  it("offers no export, and shows none, for a file that doesn't parse", () => {
    // Its exports are unknown (null): nothing after #, nothing beside it.
    const files = new Map(FILES).set("caps/broken.yaml", {
      leaf: true,
      exports: null,
    });
    const [doc, pos] = at("import: [caps/broken.yaml#|");
    const ready = EditorState.create({ doc, extensions: importLinks }).update({
      effects: setImportContext.of({
        file: "policy.yaml",
        files,
        open: () => {},
      }),
    }).state;
    expect(
      importCompletions(new CompletionContext(ready, pos, false))?.options,
    ).toEqual([]);
    const [doc2, pos2] = at("import: [caps/|");
    const level = EditorState.create({
      doc: doc2,
      extensions: importLinks,
    }).update({
      effects: setImportContext.of({
        file: "policy.yaml",
        files,
        open: () => {},
      }),
    }).state;
    const broken = importCompletions(
      new CompletionContext(level, pos2, false),
    )?.options.find((o) => o.label === "caps/broken.yaml");
    expect(broken?.detail).toBeUndefined();
  });
});

describe("importLinks", () => {
  let view: EditorView | null = null;

  // A click the links leave to the editor makes CodeMirror measure the
  // selection, which jsdom's Range cannot do.
  beforeAll(() => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => new DOMRect();
  });

  afterAll(() => {
    delete (Range.prototype as Partial<Range>).getClientRects;
    delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  });

  afterEach(() => {
    view?.destroy();
    view = null;
  });

  const DOC = `import: [caps/read.yaml, caps/refund.yaml#billing, caps/x.yaml, teams/ops.yaml]
description: caps/read.yaml
`;

  /** An editor holding `doc`, the cursor at its end, its imports known. */
  function mount(
    doc = DOC,
    open: (path: string) => void = () => {},
    extra: Extension[] = [],
  ) {
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [importLinks, ...extra],
      }),
      parent: document.body,
    });
    view.dispatch({
      effects: setImportContext.of({
        file: "policy.yaml",
        files: FILES,
        open,
      }),
    });
    return view;
  }

  /** A mousedown on the document position `pos`; jsdom lays nothing out,
   * so the position the click lands on is stubbed. */
  function clickAt(v: EditorView, pos: number, init: MouseEventInit) {
    vi.spyOn(v, "posAtCoords").mockReturnValue(pos);
    v.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, ...init }),
    );
  }

  it("underlines good entries as links and the others with the reason", () => {
    const v = mount();
    const links = [...v.dom.querySelectorAll(".cm-import-link")];
    const missing = [...v.dom.querySelectorAll(".cm-import-missing")];
    expect(links.map((e) => e.textContent)).toEqual([
      "caps/read.yaml",
      "caps/refund.yaml#billing",
    ]);
    expect(missing.map((e) => e.getAttribute("title"))).toEqual([
      "No file at caps/x.yaml",
      "teams/ops.yaml declares agents:, and only leaf files can be imported" +
        " · Ctrl+click to open teams/ops.yaml",
    ]);
  });

  it("draws nothing before it knows the open file", () => {
    view = new EditorView({
      state: EditorState.create({ doc: DOC, extensions: importLinks }),
      parent: document.body,
    });
    expect(view.dom.querySelector(".cm-import-link")).toBeNull();
  });

  it("opens the file on a Ctrl or ⌘ click, a wrong entry's file too", () => {
    const open = vi.fn();
    const v = mount(DOC, open);
    clickAt(v, DOC.indexOf("refund.yaml#") + 2, { ctrlKey: true });
    clickAt(v, DOC.indexOf("teams/ops") + 2, { metaKey: true });
    expect(open.mock.calls).toEqual([["caps/refund.yaml"], ["teams/ops.yaml"]]);
  });

  it("leaves a plain click and an entry with no file to the editor", () => {
    const open = vi.fn();
    const v = mount(DOC, open);
    clickAt(v, DOC.indexOf("caps/read.yaml") + 2, {});
    clickAt(v, DOC.indexOf("caps/x.yaml") + 2, { ctrlKey: true });
    clickAt(v, DOC.indexOf("description") + 2, { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves a Ctrl click off the text, or before it knows the file, alone", () => {
    const open = vi.fn();
    const v = mount(DOC, open);
    // A click past the end of the text lands on no position.
    vi.spyOn(v, "posAtCoords").mockReturnValue(null);
    v.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, ctrlKey: true }),
    );
    v.destroy();
    view = new EditorView({
      state: EditorState.create({ doc: DOC, extensions: importLinks }),
      parent: document.body,
    });
    clickAt(view, DOC.indexOf("caps/read.yaml") + 2, { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
  });

  describe("pointing hand", () => {
    const held = (v: EditorView) => v.dom.classList.contains("cm-import-mod");

    it("marks every entry that opens a file, a wrong one's too", () => {
      const v = mount();
      expect(
        [...v.dom.querySelectorAll(".cm-import-open")].map(
          (e) => e.textContent,
        ),
      ).toEqual([
        "caps/read.yaml",
        "caps/refund.yaml#billing",
        // Refused by the SDK, but the file exists and Ctrl+click opens it.
        "teams/ops.yaml",
      ]);
    });

    it("shows while Ctrl or ⌘ is held, and goes on release", () => {
      const v = mount();
      for (const key of ["Control", "Meta"] as const) {
        const mod = key === "Control" ? { ctrlKey: true } : { metaKey: true };
        window.dispatchEvent(new KeyboardEvent("keydown", { key, ...mod }));
        expect(held(v)).toBe(true);
        window.dispatchEvent(new KeyboardEvent("keyup", { key }));
        expect(held(v)).toBe(false);
      }
    });

    it("picks up a key pressed outside the window on the next move", () => {
      const v = mount();
      const move = (init: MouseEventInit) =>
        v.contentDOM.dispatchEvent(
          new MouseEvent("mousemove", { bubbles: true, ...init }),
        );
      const dispatch = vi.spyOn(v, "dispatch");
      // A move with no key, the hand already off: nothing to change.
      move({});
      expect(dispatch).not.toHaveBeenCalled();
      move({ metaKey: true });
      expect(held(v)).toBe(true);
      move({});
      expect(held(v)).toBe(false);
      move({ ctrlKey: true });
      expect(held(v)).toBe(true);
      // The key released in another window: leaving it drops the hand.
      window.dispatchEvent(new Event("blur"));
      expect(held(v)).toBe(false);
    });

    it("stops listening once the editor is gone", () => {
      const v = mount();
      const dispatch = vi.spyOn(v, "dispatch");
      v.destroy();
      view = null;
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }),
      );
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  describe("Tab", () => {
    /** Stands in for the page's Tab-to-indent binding, at the default
     * precedence like @uiw/react-codemirror's. */
    const indentWithTab = keymap.of([
      {
        key: "Tab",
        run: (v) => {
          v.dispatch(v.state.replaceSelection("  "));
          return true;
        },
      },
    ]);

    const tab = (v: EditorView) =>
      runScopeHandlers(
        v,
        new KeyboardEvent("keydown", { key: "Tab" }),
        "editor",
      );

    /** Opens the list and waits past its first 75ms (interactionDelay), in
     * which it ignores keys so a key pressed as it opens doesn't take an
     * option nobody has seen. */
    async function openList(v: EditorView) {
      startCompletion(v);
      await vi.waitFor(() => expect(completionStatus(v.state)).toBe("active"));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    it("takes the completion while the list is open", async () => {
      const v = mount("import: [caps/rea", () => {}, [indentWithTab]);
      await openList(v);
      expect(tab(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("import: [caps/read.yaml");
    });

    it("opens a folder's level once the folder is taken", async () => {
      const v = mount("import: [sha", () => {}, [indentWithTab]);
      await openList(v);
      expect(tab(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("import: [shared/");
      await vi.waitFor(() => expect(completionStatus(v.state)).not.toBeNull());
    });

    it("indents as before with no list open", () => {
      const v = mount("a:\nb", () => {}, [indentWithTab]);
      expect(tab(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("a:\nb  ");
    });
  });
});
