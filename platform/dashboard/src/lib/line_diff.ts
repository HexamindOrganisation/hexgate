import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";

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
  for (const chunk of Chunk.build(Text.of((before ?? "").split("\n")), b)) {
    if (chunk.toB <= chunk.fromB) continue;
    const first = b.lineAt(chunk.fromB).number;
    const last = b.lineAt(chunk.endB).number;
    for (let n = first; n <= last; n++) lines.push(n);
  }
  return lines;
}
