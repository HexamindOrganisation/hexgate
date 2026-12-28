import { AuthLink, AuthShell } from "@/components/auth/AuthShell";
import { pendingConsentReturn } from "@/lib/oauth_consent";

/** The full page of a sign-in in progress between the dashboard and the
 * identity provider: a spinner, or what went wrong and the way back. */
export function SsoStatus({ error }: { error: string | null }) {
  if (!error) {
    return <AuthShell tone="muted" title="Signing you in…" />;
  }
  return (
    <AuthShell
      tone="error"
      title="Sign-in failed"
      description={error}
      footer={
        <AuthLink to="/sign-in" state={{ from: pendingConsentReturn() }}>
          Back to sign in
        </AuthLink>
      }
    />
  );
}
