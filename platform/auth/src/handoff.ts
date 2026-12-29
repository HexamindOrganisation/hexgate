// The hand-off token: who the current Better Auth session signed in as, signed
// with the JWT plugin's EdDSA key, for platform-api's exchange. platform-api
// believes these claims without asking again. idp_iss, idp_sub, email and
// email_verified all come from the session, which took them from this sign-in's
// ID token or SAML assertion. The provider row is never read: its issuer can change between the
// session read and the signature, which would pair this sub with another IdP.
import { randomUUID } from "node:crypto";
import type { Auth } from "./auth.ts";

export const HANDOFF_AUDIENCE = "hexgate-platform-api:sso";
const LIFETIME_SECONDS = 60;

export type HandoffResult =
  | { status: 200; token: string }
  | { status: 401 }
  | { status: 500; reason: string };

export async function mintHandoffToken(auth: Auth, issuer: string, headers: Headers): Promise<HandoffResult> {
  const found = await auth.api.getSession({ headers });
  if (!found) return { status: 401 };
  const { user, session } = found;
  const { internalAdapter } = await auth.$context;
  // The user has no provider; its single account does (account linking is off).
  const accounts = await internalAdapter.findAccounts(user.id);
  if (accounts.length !== 1) return { status: 500, reason: `user ${user.id} has ${accounts.length} accounts` };
  const [account] = accounts;
  if (typeof session.idpEmail !== "string") return { status: 500, reason: `provider ${account.providerId}: ID token has no email claim` };
  if (typeof session.idpIss !== "string" || typeof session.idpSub !== "string") {
    return { status: 500, reason: `provider ${account.providerId}: session has no ID token iss or sub` };
  }
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        iss: issuer,
        aud: HANDOFF_AUDIENCE,
        iat: now,
        exp: now + LIFETIME_SECONDS,
        jti: randomUUID(),
        provider_id: account.providerId,
        idp_iss: session.idpIss,
        idp_sub: session.idpSub,
        email: session.idpEmail,
        email_verified: session.idpEmailVerified === true,
      },
    },
  });
  return { status: 200, token };
}
