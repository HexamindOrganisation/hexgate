/**
 * Policy syntax colouring for a CodeMirror view: each span the tree-walk
 * classifier finds becomes a mark with its token class, styled by the theme.
 *
 * The plugin rescans the whole document on each edit. Policy files are small
 * (≤100 lines in practice), so a full rescan is cheap; if that stops being
 * true, switch to a viewport-only walk via `view.visibleRanges`.
 */
import { RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { classifyYaml } from "./syntax/classify";
import { tokenClassName } from "./syntax/tokens";

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const span of classifyYaml(view.state.doc.toString())) {
    builder.add(
      span.from,
      span.to,
      Decoration.mark({ class: tokenClassName(span.cls) }),
    );
  }
  return builder.finish();
}

export const policySyntaxDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged) {
        this.decorations = buildDecorations(update.view);
      }
    }
  },
  {
    decorations: (instance) => instance.decorations,
  },
);
