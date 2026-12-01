import { Chunk, type DiffConfig } from "@codemirror/merge";
import { Text } from "@codemirror/state";

/** The one diff setting for a change's files: the change card's Files view
 * and the editor's marks both use it, so they agree on which lines changed.
 * The scan limit is the merge view's own default: edits spread over more
 * than a few thousand characters get a coarser diff (more lines marked)
 * instead of an unbounded one on the main thread. */
export const POLICY_DIFF_CONFIG: DiffConfig = { scanLimit: 500 };

/**
 * The lines of `after` that a change added or rewrote, 1-based and ascending,
 * from the same line diff the change card's Files view draws. Lines the change
 * only removed have no line in `after`, so they mark nothing, except where the
 * file has no final newline: there the diff counts the last line as rewritten,
 * as the Files view shows it too. A file the change created (`before` null) is
 * marked whole.
 */
export function changedLines(before: string | null, after: string): number[] {
  const b = Text.of(after.split("\n"));
  const lines: number[] = [];
  for (const chunk of Chunk.build(
    Text.of((before ?? "").split("\n")),
    b,
    POLICY_DIFF_CONFIG,
  )) {
    if (chunk.toB <= chunk.fromB) continue;
    const first = b.lineAt(chunk.fromB).number;
    const last = b.lineAt(chunk.endB).number;
    for (let n = first; n <= last; n++) lines.push(n);
  }
  return lines;
}
