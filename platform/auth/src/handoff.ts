// The hand-off token: who the current Better Auth session signed in as, signed
// with the JWT plugin's EdDSA key, for platform-api's exchange. platform-api
// believes provider_id, idp_sub and email without asking again, so each is read
// from the one place that holds it for this sign-in. email and email_verified
// come from the session, which took both from this sign-in's ID token.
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
  const { adapter, internalAdapter } = await auth.$context;
  // The user has no provider; its single account does (account linking is off).
  const accounts = await internalAdapter.findAccounts(user.id);
  if (accounts.length !== 1) return { status: 500, reason: `user ${user.id} has ${accounts.length} accounts` };
  const [account] = accounts;
  if (typeof session.idpEmail !== "string") return { status: 500, reason: `provider ${account.providerId}: ID token has no email claim` };
  const provider = await adapter.findOne<{ issuer: string }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: account.providerId }],
  });
  if (!provider) return { status: 500, reason: `no provider ${account.providerId}` };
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
        idp_iss: provider.issuer,
        idp_sub: account.accountId,
        email: session.idpEmail,
        email_verified: session.idpEmailVerified === true,
      },
    },
  });
  return { status: 200, token };
}
