// Every failed IdP callback lands on the same dashboard URL. Better Auth puts
// its own error code and description in the redirect (an unreachable token
// endpoint, a bad ID token, a refused fetch), and those tell whoever started the
// sign-in how the IdP's endpoints and the network behind them answered. The
// original error goes to the server log instead.
import { isAPIError } from "better-auth/api";

export const CALLBACK_ROUTE = "/sso/callback/:providerId";

/** The one error code the dashboard's sign-in page receives. */
const SSO_FAILED = "sso_failed";

export const ssoFailedURL = (dashboardOrigin: string) => `${dashboardOrigin}/sign-in?error=${SSO_FAILED}`;

/**
 * The query of a callback's error redirect, or null when the callback returned
 * anything else. The redirect after a successful sign-in goes to the sign-in's
 * callbackURL, so that URL must never carry an `error` parameter: one that did
 * (/sso/complete?error=none) would be sent to the failure page with the session set.
 */
export function errorRedirectQuery(returned: unknown): URLSearchParams | null {
  if (!isAPIError(returned)) return null;
  const location = new Headers(returned.headers).get("location");
  // A base, so a relative Location is read too.
  const url = location ? URL.parse(location, "http://callback") : null;
  return url?.searchParams.has("error") ? url.searchParams : null;
}

// Long enough for any IdP or fetch message, short enough that one request cannot flood the log.
const MAX_LOGGED = 200;

/**
 * One value as the log shows it: JSON-quoted, so a newline or other control
 * character in it cannot start a forged log line, and cut at MAX_LOGGED.
 * The caller who starts a sign-in chooses `error` and `error_description` freely.
 */
const quoted = (value: string) => JSON.stringify(value.slice(0, MAX_LOGGED)) + (value.length > MAX_LOGGED ? "…" : "");

/** What the log keeps of a failed callback, on one line: the provider and every error and description Better Auth gave. */
export function describeFailure(providerId: string | undefined, query: URLSearchParams): string {
  // The configured error URL already carries SSO_FAILED; Better Auth appends its own after it.
  const errors = query.getAll("error").filter(e => e !== SSO_FAILED);
  const descriptions = query.getAll("error_description");
  return [`provider ${quoted(providerId ?? "?")}`, ...[...errors, ...descriptions].map(quoted)].join(": ");
}
