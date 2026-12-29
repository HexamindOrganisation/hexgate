// The routes a browser may reach on Better Auth. Everything else is a 404, so
// the SSO plugin's provider management (register, update, delete) and every
// other built-in endpoint stay unreachable over HTTP.

import { ACS_ROUTE, CALLBACK_ROUTE } from "./callback.ts";

const ALLOWED = new Set([
  "POST /sign-in/sso",
  `GET ${CALLBACK_ROUTE}`,
  `POST ${ACS_ROUTE}`,
  "POST /sign-out",
  "GET /jwks",
]);

function onOrigin(value: unknown, origin: string): boolean {
  if (typeof value !== "string") return false;
  try {
    return new URL(value, origin).origin === origin;
  } catch {
    return false;
  }
}

/** A sign-in names its provider, and every redirect it asks for stays on the dashboard. */
export function signInAllowed(body: Record<string, unknown> | undefined, dashboardOrigin: string): boolean {
  if (typeof body?.providerId !== "string" || !body.providerId) return false;
  return (
    onOrigin(body.callbackURL, dashboardOrigin) &&
    onOrigin(body.errorCallbackURL, dashboardOrigin) &&
    (!("newUserCallbackURL" in body) || onOrigin(body.newUserCallbackURL, dashboardOrigin))
  );
}

/** Whether a browser request (method, Better Auth route pattern, body) may reach Better Auth. */
export function isAllowed(method: string, route: string, body: Record<string, unknown> | undefined, dashboardOrigin: string): boolean {
  if (!ALLOWED.has(`${method} ${route}`)) return false;
  return route !== "/sign-in/sso" || signInAllowed(body, dashboardOrigin);
}
