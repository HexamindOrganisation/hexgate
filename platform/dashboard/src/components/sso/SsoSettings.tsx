import { useState } from "react";
import { toast } from "sonner";
import { KeyRound, Trash2 } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  isSsoOff,
  ssoErrorMessage,
  useDeleteSso,
  useSsoConnection,
  type SsoConnection,
} from "@/lib/sso";
import { SsoDomains } from "./SsoDomains";
import { SsoForm } from "./SsoForm";
import { SsoSetupInfo } from "./SsoSetupInfo";

/** Changes when a save changes what the form shows, so it refills; a verify
 * refetch leaves it alone and keeps any edit in progress. */
function formKey(conn: SsoConnection | null): string {
  if (!conn) return "new";
  const names = conn.domains.map((d) => d.domain).join(",");
  return `${conn.issuer}|${conn.client_id}|${names}`;
}

/** The "Single sign-on" section of the org settings page, for owners. Renders
 * nothing while the platform has SSO off. */
export function SsoSettings({ orgId }: { orgId: string }) {
  const query = useSsoConnection(orgId);
  const del = useDeleteSso(orgId);
  const [confirmOpen, setConfirmOpen] = useState(false);

  if (query.isLoading || isSsoOff(query.error)) return null;

  const header = (
    <div className="flex items-start gap-4">
      <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <KeyRound className="size-4" />
      </span>
      <div className="min-w-0">
        <h2 className="text-sm font-medium">Single sign-on</h2>
        <p className="text-xs text-muted-foreground">
          Let your team sign in with your company's OIDC identity provider.
        </p>
      </div>
    </div>
  );

  if (query.error) {
    return (
      <Card className="space-y-4 p-5">
        {header}
        <Alert variant="destructive">
          <AlertDescription>{ssoErrorMessage(query.error)}</AlertDescription>
        </Alert>
      </Card>
    );
  }

  const conn = query.data ?? null;

  async function onDelete(): Promise<void> {
    try {
      await del.mutateAsync();
      toast.success("Single sign-on removed");
    } catch (err) {
      toast.error(ssoErrorMessage(err));
    } finally {
      setConfirmOpen(false);
    }
  }

  return (
    <Card className="space-y-5 p-5">
      {header}
      {conn?.needs_secret && (
        <Alert variant="destructive">
          <AlertDescription>
            The client secret is missing, so sign-in is failing. Enter it again
            below and save.
          </AlertDescription>
        </Alert>
      )}
      <SsoSetupInfo redirectUri={conn?.redirect_uri ?? null} />
      {/* Re-keyed so a saved or reloaded connection refills the fields. */}
      <SsoForm key={formKey(conn)} orgId={orgId} conn={conn} />
      {conn && <SsoDomains orgId={orgId} domains={conn.domains} />}
      {conn && (
        <div className="flex justify-end border-t pt-4">
          <Button
            variant="outline"
            className="gap-1.5 border-deny/40 text-deny hover:bg-deny/10 hover:text-deny"
            disabled={del.isPending}
            onClick={() => setConfirmOpen(true)}
          >
            <Trash2 className="size-4" />
            Delete connection
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Delete single sign-on?"
        description="Your team can no longer sign in through your identity provider. Existing accounts and memberships stay."
        confirmLabel="Delete connection"
        confirmVariant="destructive"
        pending={del.isPending}
        onConfirm={onDelete}
      />
    </Card>
  );
}
