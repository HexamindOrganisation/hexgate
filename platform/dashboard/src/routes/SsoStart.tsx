import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, useParams } from "react-router-dom";

import { AuthShell } from "@/components/auth/AuthShell";
import { SsoStatus } from "@/components/auth/SsoStatus";
import { Button } from "@/components/ui/button";
import {
  canStartSsoSignIn,
  startSsoSignIn,
  useConfirmedUser,
  useLogout,
} from "@/lib/auth";
import { pendingConsentReturn } from "@/lib/oauth_consent";
import { ssoSignInErrorMessage } from "@/lib/sso";

/** The identity provider's "initiate login URI" (its app tile): starts the
 * sign-in of the provider the address names. An open session is never
 * replaced without a click. */
export function SsoStartPage() {
  const { providerId = "" } = useParams();
  const { user, loading, error: userError } = useConfirmedUser();
  const logout = useLogout();
  // A query, so StrictMode's second mount does not start a second sign-in.
  const start = useQuery({
    queryKey: ["sso-start", providerId],
    queryFn: async () => {
      if (!(await canStartSsoSignIn(providerId))) return "refused";
      // An SSO user's Google or password sign-in is sent here to finish, so a
      // pending MCP consent is this sign-in's too.
      await startSsoSignIn(providerId, pendingConsentReturn() ?? undefined);
      return "started";
    },
    enabled: !loading && !user && !userError,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnReconnect: false,
  });

  if (user) {
    return (
      <AuthShell
        title={`Signed in as ${user.email}`}
        description={
          logout.isError ? "Could not sign out. Try again." : undefined
        }
      >
        <div className="space-y-3">
          <Button asChild className="w-full">
            <Link to="/">Go to the dashboard</Link>
          </Button>
          <Button
            variant="outline"
            className="w-full"
            disabled={logout.isPending}
            onClick={() => logout.mutate()}
          >
            Switch account
          </Button>
        </div>
      </AuthShell>
    );
  }
  if (start.data === "refused") {
    return (
      <Navigate
        to="/sign-in"
        replace
        state={{ from: pendingConsentReturn() }}
      />
    );
  }
  const error = userError ?? start.error;
  return <SsoStatus error={error ? ssoSignInErrorMessage(error) : null} />;
}
