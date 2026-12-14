/**
 * Keep the cursor in sight when the editor gets shorter under it.
 *
 * The diagnostics bar below the editor appears when the preview's lints come
 * back, a moment after the keystroke: the editor shrinks from the bottom and
 * nothing scrolls, so a cursor on the last lines ends up under the bar.
 * CodeMirror scrolls the cursor into view on input, not on a resize.
 *
 * This scrolls it back, just enough, when the editor shrank, has the focus,
 * and the cursor was in sight before and only the shrink hid it: a user who
 * scrolled away from the cursor is left where they are.
 */
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** Whether a shrink of the editor, from `before` to `after` pixels tall,
 * hid a cursor that was in sight: it now ends below the visible bottom, and
 * no lower than that bottom was before the shrink. */
export function hiddenByShrink({
  before,
  after,
  cursorBottom,
  visibleBottom,
  focused,
}: {
  before: number;
  after: number;
  cursorBottom: number;
  visibleBottom: number;
  focused: boolean;
}): boolean {
  if (!focused || after >= before) return false;
  return (
    cursorBottom > visibleBottom &&
    cursorBottom <= visibleBottom + (before - after)
  );
}

export const keepCursorInView = ViewPlugin.fromClass(
  class {
    height: number;
    constructor(view: EditorView) {
      this.height = view.scrollDOM.clientHeight;
    }
    update(u: ViewUpdate) {
      if (!u.geometryChanged) return;
      u.view.requestMeasure({
        read: (view) => {
          const before = this.height;
          const after = view.scrollDOM.clientHeight;
          this.height = after;
          const cursor = view.coordsAtPos(view.state.selection.main.head);
          if (!cursor) return false;
          return hiddenByShrink({
            before,
            after,
            cursorBottom: cursor.bottom,
            visibleBottom: view.scrollDOM.getBoundingClientRect().bottom,
            focused: view.hasFocus,
          });
        },
        write: (reveal, view) => {
          if (!reveal) return;
          // Not from inside the measure: a dispatch there is refused.
          setTimeout(() =>
            view.dispatch({
              effects: EditorView.scrollIntoView(
                view.state.selection.main.head,
                { y: "nearest" },
              ),
            }),
          );
        },
      });
    }
  },
);
