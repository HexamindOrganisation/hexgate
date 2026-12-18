import { useState } from "react";
import { Check, Copy } from "lucide-react";

import { Button } from "@/components/ui/button";

/** A read-only value with a Copy button. A refused clipboard write is said
 * out loud: the owner pastes this into their IdP and must not assume it
 * worked. */
export function CopyField({ label, value }: { label: string; value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
  }

  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-md bg-muted px-2 py-1.5 text-xs">
          {value}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 gap-1.5"
          aria-label={`Copy ${label}`}
          onClick={copy}
        >
          {state === "copied" ? (
            <Check className="size-3.5" />
          ) : (
            <Copy className="size-3.5" />
          )}
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {state === "failed" && (
        <p role="alert" className="text-xs text-deny">
          Couldn't copy to the clipboard. Select the value and copy it by hand.
        </p>
      )}
    </div>
  );
}
