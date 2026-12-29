// What the IdP said at this sign-in, copied onto the session as it is created.
// Better Auth keeps one account row per user and rewrites its idToken at every
// sign-in, so a later read of the account could see another sign-in's token;
// the session is created in the same transaction as that write, under the
// provider-row lock, so it reads its own.
import type { GenericEndpointContext } from "better-auth";
import { decodeJwt } from "jose";
import { ACS_ROUTE, CALLBACK_ROUTE } from "./callback.ts";
import { samlSessionClaims } from "./saml.ts";

export interface SessionClaims {
  /** The token's `iss` and `sub` (SAML: the assertion's Issuer and NameID): a sub names a person only together with its issuer. */
  idpIss?: string;
  idpSub?: string;
  /** Absent when the ID token has no email claim; the hand-off then refuses. */
  idpEmail?: string;
  idpEmailVerified: boolean;
}

/**
 * The issuer, the sub, the email and whether it is verified, all from the one
 * ID token, which Better Auth validated against the provider at the callback.
 * `email_verified` decides when present; Entra sends none, so then its
 * `xms_edov` (a boolean) does. Anything else counts as unverified.
 */
export function claimsFromIdToken(idToken: string | null | undefined): SessionClaims {
  if (!idToken) return { idpEmailVerified: false };
  const claims = decodeJwt(idToken);
  const verified =
    "email_verified" in claims
      ? claims.email_verified === true || claims.email_verified === "true"
      : claims.xms_edov === true;
  const email = typeof claims.email === "string" && claims.email ? claims.email.toLowerCase() : undefined;
  return {
    ...(claims.iss && { idpIss: claims.iss }),
    ...(claims.sub && { idpSub: claims.sub }),
    ...(email && { idpEmail: email }),
    idpEmailVerified: verified,
  };
}

const NO_TOKENS = { idToken: null, accessToken: null, refreshToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };

/**
 * databaseHooks.session.create.before: stamps a SAML sign-in's session with its
 * assertion's claims, and an OIDC callback's with its ID token's, then blanks the account's IdP tokens. Nothing reads
 * them afterwards, so the service keeps none.
 */
export async function stampSessionClaims(session: { userId: string }, ctx: GenericEndpointContext | null) {
  if (ctx?.path === ACS_ROUTE) return { data: samlSessionClaims(ctx) };
  if (ctx?.path !== CALLBACK_ROUTE) return;
  const providerId = ctx.params?.providerId;
  const accounts = await ctx.context.internalAdapter.findAccounts(session.userId);
  const account = accounts.find(a => a.providerId === providerId);
  const claims = claimsFromIdToken(account?.idToken);
  if (account) await ctx.context.internalAdapter.updateAccount(account.id, NO_TOKENS);
  return { data: claims };
}
