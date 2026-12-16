import { useState } from "react";
import { Hexagon, TriangleAlert } from "lucide-react";

import type { AssistantChange } from "@/lib/assistant";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";

/**
 * The editor's warning that the open file was saved since its draft started,
 * so a Save would be refused: by the assistant (`by`, its change named), or
 * elsewhere (another tab, a colleague), or deleted. Its two choices say what
 * they cost: Discard mine drops the draft for the stored file (closing the
 * tab of a deleted one), once confirmed, as it can't be undone; Keep mine
 * keeps it, and the next Save overwrites the stored file, or creates the
 * deleted one again.
 */
export function StaleDraftBar({
  name,
  by,
  deleted,
  onReload,
  onKeep,
}: {
  /** The open file, for the confirm. */
  name: string;
  by: AssistantChange | null;
  deleted: boolean;
  onReload: () => void;
  onKeep: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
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
          onClick={() => setConfirming(true)}
        >
          Discard mine
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 cursor-pointer px-2 text-[11px]"
          onClick={onKeep}
        >
          {deleted
            ? "Keep mine, create it again"
            : "Keep mine, overwrite theirs"}
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Discard your edits to ${name}?`}
        description={
          deleted
            ? "Your unsaved edits are dropped and the tab closes: the file no longer exists. This can't be undone."
            : "Your unsaved edits are dropped, and the editor shows the file as it is saved now. This can't be undone."
        }
        confirmLabel="Discard mine"
        onConfirm={() => {
          setConfirming(false);
          onReload();
        }}
      />
    </div>
  );
}
