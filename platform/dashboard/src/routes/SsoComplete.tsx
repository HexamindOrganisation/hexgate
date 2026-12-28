import { Navigate } from "react-router-dom";

import { SsoStatus } from "@/components/auth/SsoStatus";
import { useSsoExchange } from "@/lib/auth";
import { ssoSignInErrorMessage } from "@/lib/sso";

/** Where the identity provider's sign-in returns. Signed in, it goes home;
 * ProtectedRoute sends a pending MCP consent on from there. */
export function SsoCompletePage() {
  const exchange = useSsoExchange();
  if (exchange.data) return <Navigate to="/" replace />;
  return (
    <SsoStatus
      error={exchange.error ? ssoSignInErrorMessage(exchange.error) : null}
    />
  );
}
