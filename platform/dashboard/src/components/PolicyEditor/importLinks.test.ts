import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import {
  importLinks,
  importRefs,
  importTarget,
  setImportContext,
} from "./importLinks";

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
});
