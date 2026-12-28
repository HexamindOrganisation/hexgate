import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  buildPut,
  isRealDomain,
  ssoWriteErrorMessage,
  usePutSso,
  type SsoConnection,
} from "@/lib/sso";

/** Create or replace the connection. The secret field is write-only: it is
 * never filled from the server and is cleared after a save. */
export function SsoForm({
  orgId,
  conn,
  onSaved,
}: {
  orgId: string;
  conn: SsoConnection | null;
  /** A save can remount this form, so the parent takes the focus. */
  onSaved: () => void;
}) {
  const put = usePutSso(orgId);
  const [issuer, setIssuer] = useState(conn?.issuer ?? "");
  const [clientId, setClientId] = useState(conn?.client_id ?? "");
  const [secret, setSecret] = useState("");
  const [domains, setDomains] = useState(
    (conn?.domains ?? [])
      .map((d) => d.domain)
      .filter(isRealDomain)
      .join("\n"),
  );
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    const body = buildPut(conn, { issuer, clientId, secret, domains });
    if (typeof body === "string") {
      setError(body);
      return;
    }
    setError(null);
    try {
      await put.mutateAsync(body);
      setSecret("");
      toast.success("Single sign-on saved");
      onSaved();
    } catch (err) {
      setError(ssoWriteErrorMessage(err));
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="sso-issuer">Issuer</Label>
        <Input
          id="sso-issuer"
          value={issuer}
          autoComplete="off"
          placeholder="https://login.example.com"
          onChange={(e) => setIssuer(e.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="sso-client-id">Client ID</Label>
        <Input
          id="sso-client-id"
          value={clientId}
          autoComplete="off"
          onChange={(e) => setClientId(e.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="sso-client-secret">Client secret</Label>
        <Input
          id="sso-client-secret"
          type="password"
          value={secret}
          autoComplete="new-password"
          placeholder={conn ? "Leave blank to keep the current secret" : ""}
          onChange={(e) => setSecret(e.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="sso-domains">Domains</Label>
        <textarea
          id="sso-domains"
          value={domains}
          rows={3}
          placeholder="example.com"
          className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm"
          onChange={(e) => setDomains(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          One per line, at most 50. Removing a domain here drops its claim.
        </p>
      </div>
      {error && (
        <p role="alert" className="text-xs text-deny">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={put.isPending}>
          {put.isPending
            ? "Saving…"
            : conn
              ? "Save changes"
              : "Create connection"}
        </Button>
      </div>
    </form>
  );
}
