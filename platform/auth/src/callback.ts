// Every IdP callback the handler refuses, OIDC or SAML, lands on the same dashboard URL. Better Auth puts
// its own error code and description in the redirect (an unreachable token
// endpoint, a bad ID token, a refused fetch), and those tell whoever started the
// sign-in how the IdP's endpoints and the network behind them answered. The
// original error goes to the server log instead.
import { isAPIError } from "better-auth/api";

export const CALLBACK_ROUTE = "/sso/callback/:providerId";
/** Where a SAML IdP makes the browser post its signed answer. */
export const ACS_ROUTE = "/sso/saml2/sp/acs/:providerId";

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

/** Any refusal of a SAML answer, for the log, or null for the redirect after a sign-in. Better Auth redirects only some. */
export function samlFailure(returned: unknown): URLSearchParams | null {
  const query = errorRedirectQuery(returned);
  if (query || !isAPIError(returned) || new Headers(returned.headers).has("location")) return query;
  return new URLSearchParams({ error: String(returned.body?.code ?? returned.status), error_description: returned.message });
}

// The caller who starts a sign-in chooses `error` and `error_description`
// freely (the IdP's error path, and an errorCallbackURL whose query only the
// origin check sees), so the log line is built to hold for any count and content.

/** Long enough for an Entra AADSTS description with its trace, correlation id and timestamp. */
const MAX_VALUE = 1_000;
/** The whole line, after escaping, whatever the number of values. */
export const MAX_LINE = 2_000;
/** Kept free for the " +N more" marker, with N up to 8 digits; the final cut covers a longer one. */
const MARKER_ROOM = 16;

/**
 * One value as the log shows it: JSON-quoted, with every character outside
 * printable ASCII written as \uXXXX, so no line break, control or bidi
 * character reaches the log. Cut at MAX_VALUE, marked with "...".
 */
function quoted(value: string): string {
  const json = JSON.stringify(value.slice(0, MAX_VALUE));
  const ascii = json.replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return value.length > MAX_VALUE ? `${ascii}...` : ascii;
}

/**
 * What the log keeps of a failed callback, as one printable-ASCII line of at
 * most MAX_LINE characters: the provider, then every error and description
 * Better Auth gave, as many as fit, then "+N more" for the rest.
 */
export function describeFailure(providerId: string | undefined, query: URLSearchParams): string {
  // The configured error URL already carries SSO_FAILED; Better Auth appends its own after it.
  const values = [...query.getAll("error").filter(e => e !== SSO_FAILED), ...query.getAll("error_description")];
  let line = `provider ${quoted(providerId ?? "?")}`;
  for (const [i, value] of values.entries()) {
    const next = `${line}: ${quoted(value)}`;
    if (next.length > MAX_LINE - MARKER_ROOM) {
      line += ` +${values.length - i} more`;
      break;
    }
    line = next;
  }
  // The provider alone, or the marker, can still pass the cap.
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 3)}...` : line;
}
