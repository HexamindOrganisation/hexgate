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

import {
  importCompletions,
  importItemAt,
  importLinks,
  importRefs,
  importTarget,
  setImportContext,
} from "./importLinks";

/** `text` with `|` marking the cursor: the text, and the cursor's offset. */
function at(marked: string): [string, number] {
  return [marked.replace("|", ""), marked.indexOf("|")];
}

describe("importItemAt", () => {
  it("finds the path typed in a flow list", () => {
    expect(importItemAt(...at("import: [|"))).toEqual({ from: 9, typed: "" });
    expect(importItemAt(...at("import: [a.yaml, ca|"))).toEqual({
      from: 17,
      typed: "ca",
    });
    expect(importItemAt(...at('  import: ["ca|'))).toEqual({
      from: 12,
      typed: "ca",
    });
  });

  it("finds the path typed in a block list under import", () => {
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
});

describe("importCompletions", () => {
  function complete(marked: string, file: string) {
    const [doc, pos] = at(marked);
    const state = EditorState.create({ doc, extensions: importLinks });
    const ready = state.update({
      effects: setImportContext.of({
        file,
        known: new Set(["policy.yaml", "caps/read.yaml", "caps/refund.yaml"]),
        open: () => {},
      }),
    }).state;
    return importCompletions(new CompletionContext(ready, pos, false));
  }

  it("offers the other files, relative to the open file", () => {
    const result = complete("import: [|", "caps/refund.yaml");
    expect(result?.options.map((o) => o.label)).toEqual([
      "read.yaml",
      "../policy.yaml",
    ]);
  });

  it("replaces what is typed so far", () => {
    const result = complete("import: [ca|", "policy.yaml");
    expect(result?.from).toBe(9);
    expect(result?.options.map((o) => o.label)).toEqual([
      "caps/read.yaml",
      "caps/refund.yaml",
    ]);
  });

  it("offers nothing outside an import list", () => {
    expect(complete("tools: [|", "policy.yaml")).toBeNull();
  });
});

const ENTRY = `version: 1
import: [caps/a.yaml, "caps/b.yaml"]
description: caps/a.yaml
agents:
  bot:
    roles:
      r:
        import:
          - caps/c.yaml
          - './d.yaml'
`;

describe("importRefs", () => {
  it("finds every path of flow and block import lists, quotes left out", () => {
    const refs = importRefs(ENTRY);
    expect(refs.map((r) => r.ref)).toEqual([
      "caps/a.yaml",
      "caps/b.yaml",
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

describe("importTarget", () => {
  const ctx = { file: "caps/x.yaml", known: new Set(["caps/a.yaml"]) };

  it("opens a file of the project", () => {
    expect(importTarget(ctx, "a.yaml")).toEqual({ path: "caps/a.yaml" });
  });

  it("names the path it found no file at", () => {
    expect(importTarget(ctx, "b.yaml")).toEqual({
      missing: "No file at caps/b.yaml",
    });
  });

  it("says a path leaves the project", () => {
    expect(importTarget(ctx, "../../a.yaml")).toEqual({
      missing: "This path leaves the project",
    });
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

  function mount(open: (path: string) => void) {
    view = new EditorView({
      state: EditorState.create({ doc: ENTRY, extensions: importLinks }),
      parent: document.body,
    });
    view.dispatch({
      effects: setImportContext.of({
        file: "policy.yaml",
        known: new Set(["caps/a.yaml", "caps/c.yaml"]),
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

  it("underlines found paths as links and the others as missing", () => {
    const v = mount(() => {});
    const links = [...v.dom.querySelectorAll(".cm-import-link")];
    const missing = [...v.dom.querySelectorAll(".cm-import-missing")];
    expect(links.map((e) => e.textContent)).toEqual([
      "caps/a.yaml",
      "caps/c.yaml",
    ]);
    expect(missing.map((e) => e.getAttribute("title"))).toEqual([
      "No file at caps/b.yaml",
      "No file at d.yaml",
    ]);
  });

  it("draws nothing before it knows the open file", () => {
    view = new EditorView({
      state: EditorState.create({
        doc: ENTRY,
        extensions: importLinks,
      }),
      parent: document.body,
    });
    expect(view.dom.querySelector(".cm-import-link")).toBeNull();
  });

  it("opens the file on a Ctrl or ⌘ click", () => {
    const open = vi.fn();
    const v = mount(open);
    const at = ENTRY.indexOf("caps/c.yaml") + 2;
    clickAt(v, at, { ctrlKey: true });
    clickAt(v, at, { metaKey: true });
    expect(open.mock.calls).toEqual([["caps/c.yaml"], ["caps/c.yaml"]]);
  });

  it("leaves a plain click and a missing path to the editor", () => {
    const open = vi.fn();
    const v = mount(open);
    clickAt(v, ENTRY.indexOf("caps/c.yaml") + 2, {});
    clickAt(v, ENTRY.indexOf("caps/b.yaml") + 2, { ctrlKey: true });
    clickAt(v, ENTRY.indexOf("description") + 2, { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
  });

  describe("Tab", () => {
    /** An editor holding `doc`, the cursor at its end, its imports known. */
    function editorAt(doc: string, extra: Extension[] = []) {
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
          known: new Set(["caps/read.yaml"]),
          open: () => {},
        }),
      });
      return view;
    }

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

    it("takes the completion while the list is open", async () => {
      // The page's editor also binds Tab to indent; the list must win.
      const v = editorAt("import: [ca", [indentWithTab]);
      startCompletion(v);
      await vi.waitFor(() => expect(completionStatus(v.state)).toBe("active"));
      // The list ignores keys for its first 75ms (interactionDelay), so a
      // key pressed as it opens doesn't take an option nobody has seen.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tab(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("import: [caps/read.yaml");
    });

    it("indents as before with no list open", () => {
      const v = editorAt("a:\nb", [indentWithTab]);
      expect(tab(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("a:\nb  ");
    });
  });
});
