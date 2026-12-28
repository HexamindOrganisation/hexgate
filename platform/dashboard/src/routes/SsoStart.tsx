import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router-dom";

import { SsoStatus } from "@/components/auth/SsoStatus";
import { startSsoSignIn } from "@/lib/auth";
import { pendingConsentReturn } from "@/lib/oauth_consent";
import { ssoSignInErrorMessage } from "@/lib/sso";

/** The identity provider's "initiate login URI" (its app tile): starts the
 * sign-in of the provider the address names. */
export function SsoStartPage() {
  const { providerId = "" } = useParams();
  // A query, so StrictMode's second mount does not start a second sign-in.
  const start = useQuery({
    queryKey: ["sso-start", providerId],
    queryFn: async () => {
      // An SSO user's Google or password sign-in is sent here to finish, so a
      // pending MCP consent is this sign-in's too.
      await startSsoSignIn(providerId, pendingConsentReturn() ?? undefined);
      return true;
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnReconnect: false,
  });
  return (
    <SsoStatus
      error={start.error ? ssoSignInErrorMessage(start.error) : null}
    />
  );
}
