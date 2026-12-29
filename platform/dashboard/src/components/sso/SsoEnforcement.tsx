import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useMembers } from "@/lib/members";
import {
  BREAK_GLASS_REQUIRED,
  ssoWriteErrorMessage,
  usePatchSso,
  type SsoConnection,
} from "@/lib/sso";

/** Radix's Select takes no empty value. */
const NO_ONE = "none";

/** Require SSO on the verified domains, and pick the one owner exempt from
 * it. Edits sit over the stored values, so a refetch neither drops them nor
 * needs a remount, which would lose the focus. */
export function SsoEnforcement({
  orgId,
  conn,
}: {
  orgId: string;
  conn: SsoConnection;
}) {
  const members = useMembers(orgId);
  const patch = usePatchSso(orgId);
  const [edit, setEdit] = useState<{ owner?: string; enforced?: boolean }>({});
  const [error, setError] = useState<string | null>(null);

  const owners = members.data?.filter((m) => m.role === "owner");
  const stored = conn.break_glass_user_id;
  const owner = edit.owner ?? stored ?? NO_ONE;
  const enforced = edit.enforced ?? conn.enforced;
  // Demoted or removed behind this page's back, or their account is deleted
  // (then the id is null and enforcement still on): the exemption is void.
  const ownerGone =
    owners !== undefined &&
    edit.owner === undefined &&
    (stored ? !owners.some((m) => m.user_id === stored) : conn.enforced);
  const hasVerified = conn.domains.some((d) => d.verified_at);

  async function onSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (patch.isPending) return;
    if (enforced && owner === NO_ONE) {
      setError(BREAK_GLASS_REQUIRED);
      return;
    }
    setError(null);
    try {
      await patch.mutateAsync({
        enforced,
        break_glass_user_id: owner === NO_ONE ? null : owner,
      });
      setEdit({});
      toast.success("Sign-in rules saved");
    } catch (err) {
      setError(ssoWriteErrorMessage(err));
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      aria-label="Require single sign-on"
      className="space-y-4 border-t pt-4"
    >
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Require single sign-on</h3>
        <p className="text-xs text-muted-foreground">
          People who have signed in with SSO can no longer use a password or
          Google. Require it to refuse those for everyone else on your verified
          domains too. Sessions already open are not ended.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="sso-break-glass">
          Owner who can sign in without SSO
        </Label>
        <Select
          value={owner}
          onValueChange={(value) =>
            setEdit({
              owner: value,
              // Without that owner, nothing can be required.
              enforced: value === NO_ONE ? false : edit.enforced,
            })
          }
          disabled={!owners}
        >
          <SelectTrigger id="sso-break-glass">
            <SelectValue placeholder="Choose an owner" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_ONE}>No one</SelectItem>
            {owners?.map((m) => (
              <SelectItem key={m.user_id} value={m.user_id}>
                {m.email}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          Your way back in when the identity provider is down. They keep their
          password, its reset and Google.
        </p>
        {ownerGone && (
          <p className="text-xs text-deny">
            The owner chosen before is no longer an owner, so no one can sign in
            without SSO. Choose another one.
          </p>
        )}
        {members.isError && !owners && (
          <p className="text-xs text-deny">
            Could not load the owners. Reload the page to try again.
          </p>
        )}
      </div>
      <label className="flex items-center gap-3 text-sm">
        <input
          type="checkbox"
          checked={enforced}
          onChange={(e) => setEdit({ ...edit, enforced: e.target.checked })}
          className="size-4 accent-[hsl(var(--primary))]"
        />
        Require SSO for everyone on the verified domains
      </label>
      {enforced && !hasVerified && (
        <p className="text-xs text-muted-foreground">
          No domain is verified yet, so this applies to no one until one is.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-deny">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        {/* Not disabled while saving: that would drop the focus. */}
        <Button type="submit" aria-disabled={patch.isPending}>
          {patch.isPending ? "Saving…" : "Save sign-in rules"}
        </Button>
      </div>
    </form>
  );
}
