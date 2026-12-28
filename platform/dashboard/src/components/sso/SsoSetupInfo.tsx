import { CopyField } from "./CopyField";

/** The last path segment of the redirect URI is the provider id. */
function initiateLoginUri(redirectUri: string): string {
  const providerId = redirectUri.split("/").filter(Boolean).pop() ?? "";
  return `${window.location.origin}/sso/start/${providerId}`;
}

/** What the owner enters at their identity provider. The two URIs carry the
 * connection's provider id, so they exist once the connection is saved. */
export function SsoSetupInfo({ redirectUri }: { redirectUri: string | null }) {
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium">Register Hexgate at your IdP</h3>
      {redirectUri ? (
        <>
          <CopyField label="Redirect URI" value={redirectUri} />
          <CopyField
            label="Initiate login URI"
            value={initiateLoginUri(redirectUri)}
          />
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          The redirect URI and the initiate login URI appear here once you save
          the connection.
        </p>
      )}
      <CopyField label="Scopes" value="openid email profile" />
      <p className="text-xs text-muted-foreground">
        The ID token must carry the <code>email</code> claim, and the IdP must
        mark the address verified. On Entra, add both <code>email</code> and{" "}
        <code>xms_edov</code> as optional ID token claims: Entra marks a
        verified address with <code>xms_edov</code>.
      </p>
    </div>
  );
}
