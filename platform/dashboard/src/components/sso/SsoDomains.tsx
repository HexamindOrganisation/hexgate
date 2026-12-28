import { useRef } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  isRealDomain,
  ssoErrorMessage,
  useVerifySsoDomain,
  type SsoDomain,
} from "@/lib/sso";
import { CopyField } from "./CopyField";

/** The claimed domains, each with the TXT record that proves it. */
export function SsoDomains({
  orgId,
  domains,
}: {
  orgId: string;
  domains: SsoDomain[];
}) {
  const verify = useVerifySsoDomain(orgId);
  const shown = domains.filter((d) => isRealDomain(d.domain));
  if (shown.length === 0) return null;

  async function onVerify(domain: string): Promise<boolean> {
    try {
      await verify.mutateAsync(domain);
      toast.success(`${domain} verified`);
      return true;
    } catch (err) {
      toast.error(ssoErrorMessage(err));
      return false;
    }
  }

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium">Domains</h3>
      <p className="text-xs text-muted-foreground">
        Sign-in by SSO starts for an email only once its domain is verified: add
        the TXT record at your DNS provider, then click Verify.
      </p>
      {shown.map((d) => (
        <DomainRow
          key={d.domain}
          domain={d}
          pending={verify.isPending}
          onVerify={() => onVerify(d.domain)}
        />
      ))}
    </div>
  );
}

function DomainRow({
  domain: d,
  pending,
  onVerify,
}: {
  domain: SsoDomain;
  pending: boolean;
  /** Resolves to whether the domain is now verified. */
  onVerify: () => Promise<boolean>;
}) {
  const row = useRef<HTMLDivElement>(null);

  async function verifyAndKeepFocus(): Promise<void> {
    if (!(await onVerify())) return;
    // Verifying removes the button and the copy fields. Keep the focus in the
    // row, unless the owner has moved on to something else meanwhile.
    const active = document.activeElement;
    if (active === document.body || row.current?.contains(active)) {
      row.current?.focus();
    }
  }

  return (
    <div
      ref={row}
      role="group"
      aria-label={d.domain}
      tabIndex={-1}
      className="space-y-2 rounded-lg border p-3"
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-sm">{d.domain}</span>
        {d.verified_at ? (
          <Badge variant="success">Verified</Badge>
        ) : (
          <Button
            type="button"
            size="sm"
            className="ml-auto"
            disabled={pending}
            aria-label={`Verify ${d.domain}`}
            onClick={() => void verifyAndKeepFocus()}
          >
            Verify
          </Button>
        )}
      </div>
      {!d.verified_at && (
        <>
          <CopyField label={`TXT name for ${d.domain}`} value={d.txt_name} />
          <CopyField label={`TXT value for ${d.domain}`} value={d.txt_value} />
        </>
      )}
    </div>
  );
}
