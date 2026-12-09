import { Hexagon, TriangleAlert } from "lucide-react";

import type { AssistantChange } from "@/lib/assistant";
import { Button } from "@/components/ui/button";

/**
 * The editor's warning that the open file was saved since its draft started,
 * so a Save would be refused: by the assistant (`by`, its change named), or
 * elsewhere (another tab, a colleague), or deleted. Reload drops the draft
 * for the stored file; Keep my edits keeps it, and the next Save replaces
 * the stored file knowingly.
 */
export function StaleDraftBar({
  by,
  deleted,
  onReload,
  onKeep,
}: {
  by: AssistantChange | null;
  deleted: boolean;
  onReload: () => void;
  onKeep: () => void;
}) {
  const what = by
    ? "Changed by the assistant since you started editing"
    : deleted
      ? "Deleted since you started editing"
      : "Changed since you started editing";
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-2 border-b border-approval/30 bg-approval/10 px-3 py-1 text-[11px]"
    >
      {by ? (
        <Hexagon className="size-3 shrink-0 text-approval" />
      ) : (
        <TriangleAlert className="size-3 shrink-0 text-approval" />
      )}
      <span className="shrink-0 font-medium">{what}</span>
      {by && (
        <span className="truncate text-muted-foreground" title={by.summary}>
          {by.summary}
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="h-6 cursor-pointer px-2 text-[11px]"
          onClick={onReload}
        >
          Reload
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 cursor-pointer px-2 text-[11px]"
          onClick={onKeep}
        >
          Keep my edits
        </Button>
      </div>
    </div>
  );
}
