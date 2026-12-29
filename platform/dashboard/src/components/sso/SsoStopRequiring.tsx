import { useState } from "react";

import { Button } from "@/components/ui/button";
import { ssoWriteErrorMessage, usePatchSso } from "@/lib/sso";

/** The owner's way to let everyone back in while the sign-in service is down.
 * The connection cannot be read then, so this shows no current state and only
 * turns the requirement off. */
export function SsoStopRequiring({ orgId }: { orgId: string }) {
  const patch = usePatchSso(orgId);
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();

  async function onClick(): Promise<void> {
    if (patch.isPending) return;
    setMessage(undefined);
    try {
      await patch.mutateAsync({ enforced: false });
      setMessage({ ok: true, text: "Single sign-on is no longer required." });
    } catch (err) {
      setMessage({ ok: false, text: ssoWriteErrorMessage(err) });
    }
  }

  return (
    <div className="space-y-3 border-t pt-4">
      <p className="text-xs text-muted-foreground">
        If single sign-on is required on your domains, people without another
        way in are locked out until the service is back. You can stop requiring
        it now. People who have already signed in with SSO still need it.
      </p>
      {/* Not disabled while saving: that would drop the focus. */}
      <Button
        type="button"
        variant="outline"
        aria-disabled={patch.isPending}
        onClick={onClick}
      >
        {patch.isPending ? "Saving…" : "Stop requiring single sign-on"}
      </Button>
      {message && (
        <p
          role={message.ok ? "status" : "alert"}
          className={message.ok ? "text-xs" : "text-xs text-deny"}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}
