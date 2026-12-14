// After each SSO callback, record on the new session the email this sign-in
// gave and whether the IdP said it is verified. Better Auth stores its users
// with emailVerified=false whatever the IdP says, and rewrites user.email at
// every sign-in, so only the session keeps the two together for its sign-in.
import { createAuthMiddleware } from "better-auth/api";
import { decodeJwt } from "jose";

/**
 * True only when the ID token says the email is verified and that email is the
 * one Better Auth stored for the user. `email_verified` decides when present;
 * Entra sends none, so then its `xms_edov` (a boolean) does. Anything else, or a
 * token whose email differs from the profile's, counts as unverified.
 */
export function idTokenVouchesFor(idToken: string | null | undefined, email: string): boolean {
  if (!idToken) return false;
  const claims = decodeJwt(idToken);
  const verified =
    "email_verified" in claims
      ? claims.email_verified === true || claims.email_verified === "true"
      : claims.xms_edov === true;
  return verified && typeof claims.email === "string" && claims.email.toLowerCase() === email.toLowerCase();
}

export const captureEmailClaims = createAuthMiddleware(async ctx => {
  if (ctx.path !== "/sso/callback/:providerId") return;
  const created = ctx.context.newSession;
  const providerId = ctx.params?.providerId;
  if (!created || !providerId) return;
  const accounts = await ctx.context.internalAdapter.findAccounts(created.user.id);
  const account = accounts.find(a => a.providerId === providerId);
  await ctx.context.internalAdapter.updateSession(created.session.token, {
    idpEmail: created.user.email.toLowerCase(),
    idpEmailVerified: idTokenVouchesFor(account?.idToken, created.user.email),
  });
});
