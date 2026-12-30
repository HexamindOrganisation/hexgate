// Better Auth: runs the OIDC or SAML sign-in and reports who signed in. It decides
// no access question; platform-api does (which connection a domain routes to,
// who is admitted, which org they join).
import { sso } from "@better-auth/sso";
import { betterAuth, type GenericEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isAllowed } from "./allowlist.ts";
import { ACS_ROUTE, CALLBACK_ROUTE, describeFailure, errorRedirectQuery, samlFailure, ssoFailedURL } from "./callback.ts";
import { stampSessionClaims } from "./claims.ts";
import type { AuthConfig } from "./config.ts";
import { hardenSignatureChecks, readAssertion, startedHere } from "./saml.ts";

hardenSignatureChecks();

export type AuthOptions = Pick<AuthConfig, "secret" | "issuer"> & {
  /** Owned by the caller, which closes it. */
  pool: pg.Pool;
  /** Tests and loopback dev only: extra origins Better Auth may fetch from although they are not public (a local IdP). */
  extraTrustedOrigins?: string[];
};

export function createAuth(options: AuthOptions) {
  // The dashboard and this service share the app host's origin.
  const dashboardOrigin = new URL(options.issuer).origin;
  const ssoFailed = ssoFailedURL(dashboardOrigin);
  /** Logs why a sign-in failed and returns the one redirect that says so. */
  const failSignIn = (ctx: GenericEndpointContext, query: URLSearchParams) => {
    console.error("sso callback failed:", describeFailure(ctx.params?.providerId, query));
    return ctx.redirect(ssoFailed);
  };
  // How long a person may take at the IdP: as long as Better Auth keeps the
  // state row. Its sign-in cookies and its record of the SAML request last 5
  // minutes by default, which a slow MFA enrolment outlasts.
  const signInSeconds = 600;
  return betterAuth({
    baseURL: dashboardOrigin,
    basePath: "/api/auth",
    secret: options.secret,
    database: options.pool,
    telemetry: { enabled: false },
    // nginx limits /api/auth/ per client IP. In here the client IP is not known
    // (no trusted forwarding header), so Better Auth's limiter would put every
    // user in one bucket and throttle all sign-ins together.
    rateLimit: { enabled: false },
    // Issuer origins never go here: a trusted origin skips the SSRF guard on
    // its endpoints and passes callbackURL checks.
    trustedOrigins: [dashboardOrigin, ...(options.extraTrustedOrigins ?? [])],
    // A callback Better Auth cannot tie to a sign-in (state expired after 10
    // minutes at the IdP, a back button) lands on the dashboard, not on /error.
    // The after hook below then drops the error Better Auth appends to it.
    onAPIError: { errorURL: ssoFailed },
    // Throwaway: the dashboard exchanges the hand-off token and signs out.
    session: {
      expiresIn: 300,
      additionalFields: {
        idpIss: { type: "string", required: false, input: false },
        idpSub: { type: "string", required: false, input: false },
        idpEmail: { type: "string", required: false, input: false },
        idpEmailVerified: { type: "boolean", required: false, input: false },
      },
    },
    advanced: {
      cookies: {
        state: { attributes: { maxAge: signInSeconds } },
        // A SAML IdP answers with a cross-site post, which carries no Lax cookie.
        relay_state: { attributes: { sameSite: "none", secure: true, httpOnly: true, maxAge: signInSeconds } },
      },
    },
    user: {
      validateUserInfo: async ({ source }) => (source.method === "sso-saml" ? readAssertion(source.sso?.profile) : undefined),
    },
    // One account per user, so the hand-off's provider and sub are unambiguous.
    account: { accountLinking: { enabled: false } },
    databaseHooks: {
      // Better Auth finds a returning user by account (provider + sub) first and
      // by email only when none matches. No user stores an IdP's email, so that
      // email lookup never finds one: no other IdP's user, and no row left
      // behind, can hold a person's address and refuse their sign-in.
      user: { create: { before: async () => ({ data: { email: `${randomUUID()}@sso.invalid` } }) } },
      session: { create: { before: stampSessionClaims } },
    },
    plugins: [
      // platform-api owns domains and writes providers through the adapter.
      sso({ providersLimit: 0, domainVerification: { enabled: false }, saml: { requireTimestamps: true, requestTTL: signInSeconds * 1000 } }),
      // No audience here: only the hand-off sets one, so no other JWT carries it.
      jwt({ jwks: { keyPairConfig: { alg: "EdDSA" } } }),
    ],
    hooks: {
      // Server-side calls (auth.api.*) carry no request and pass.
      before: createAuthMiddleware(async ctx => {
        if (!ctx.request) return;
        if (!isAllowed(ctx.request.method, ctx.path, ctx.body, dashboardOrigin)) throw new APIError("NOT_FOUND");
        if (ctx.path === ACS_ROUTE && !(await startedHere(ctx))) {
          throw failSignIn(ctx, new URLSearchParams({ error: "relay_state_mismatch" }));
        }
      }),
      after: createAuthMiddleware(async ctx => {
        if (ctx.path !== CALLBACK_ROUTE && ctx.path !== ACS_ROUTE) return;
        const { returned } = ctx.context;
        const query = ctx.path === ACS_ROUTE ? samlFailure(returned) : errorRedirectQuery(returned);
        if (!query) return;
        failSignIn(ctx, query);
        // Thrown, the redirect would keep the refusal's own status (a 404, say) and
        // show a blank page. failSignIn has replaced the Location Better Auth set.
        return new Response(null, { status: 302 });
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
