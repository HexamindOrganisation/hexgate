import { Hexagon, X } from "lucide-react";

import type { AssistantChange } from "@/lib/assistant";

/**
 * The editor's note that the open file holds what the assistant's latest
 * change to it wrote, with that change's summary. The page decides when it
 * shows (`shownChange`); a buffer with edits keeps them, and says nothing here.
 */
export function AssistantChangeBar({
  shown,
  onDismiss,
}: {
  /** The change to name and the bar's key; null hides the bar. */
  shown: { change: AssistantChange; key: string } | null;
  onDismiss: (key: string) => void;
}) {
  if (!shown) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-y border-border/60 bg-action/10 px-3 py-1 text-[11px]">
      <Hexagon className="size-3 shrink-0 text-action" />
      <span className="shrink-0 font-medium">Changed by the assistant</span>
      <span
        className="truncate text-muted-foreground"
        title={shown.change.summary}
      >
        {shown.change.summary}
      </span>
      <button
        type="button"
        onClick={() => onDismiss(shown.key)}
        title="Dismiss"
        aria-label="Dismiss"
        className="ml-auto shrink-0 rounded p-0.5 hover:bg-accent"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}
