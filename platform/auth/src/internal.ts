// Provider management for platform-api only, on the compose network and never
// through nginx. Rows are written through Better Auth's adapter, not its
// management endpoints: those are closed to everyone (providersLimit: 0 and
// the allowlist), this service's own calls included.
import { constantTimeEqual } from "better-auth/crypto";
import type { Auth } from "./auth.ts";

type Adapter = Awaited<Auth["$context"]>["adapter"];
type Tx = Parameters<Parameters<Adapter["transaction"]>[0]>[0];

export interface ProviderInput {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksEndpoint: string;
  userInfoEndpoint?: string;
  domain: string;
}

interface StoredOIDCConfig extends Omit<ProviderInput, "domain"> {
  clientSecret: string;
}

const REQUIRED = ["issuer", "clientId", "authorizationEndpoint", "tokenEndpoint", "jwksEndpoint", "domain"] as const;
const OPTIONAL = ["clientSecret", "userInfoEndpoint"] as const;

export function parseProviderInput(body: unknown): ProviderInput | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (REQUIRED.some(k => typeof b[k] !== "string" || !b[k])) return null;
  if (OPTIONAL.some(k => k in b && typeof b[k] !== "string")) return null;
  return b as unknown as ProviderInput;
}

export function bearerMatches(header: string | undefined, token: string): boolean {
  return constantTimeEqual(header ?? "", `Bearer ${token}`);
}

// Better Auth requires an owning user on every provider row (ssoProvider.userId
// is NOT NULL). platform-api owns them all, so one user with no account stands
// for it; nobody can sign in as it. Created once at start-up.
export const OWNER_USER_ID = "hexgate-platform-api";

export async function ensureOwnerUser(adapter: Adapter) {
  const where = [{ field: "id", value: OWNER_USER_ID }];
  if (await adapter.findOne({ model: "user", where })) return;
  const now = new Date();
  await adapter.create({
    model: "user",
    data: { id: OWNER_USER_ID, email: "platform-api@hexgate.invalid", name: "platform-api", emailVerified: false, createdAt: now, updatedAt: now },
    forceAllowId: true,
  });
}

async function findProvider(db: Adapter | Tx, providerId: string) {
  return db.findOne<{ oidcConfig: string }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: providerId }],
  });
}

/** Deletes the Better Auth users who signed in through this provider, with their accounts and sessions. */
async function deleteProviderUsers(tx: Tx, providerId: string) {
  const accounts = await tx.findMany<{ userId: string }>({
    model: "account",
    where: [{ field: "providerId", value: providerId }],
    limit: 10_000, // the adapter's default is 100
  });
  // Every user here has an account, so the owner (who has none) never is.
  const userIds = [...new Set(accounts.map(a => a.userId))];
  if (!userIds.length) return;
  const byUser = [{ field: "userId", operator: "in" as const, value: userIds }];
  await tx.deleteMany({ model: "session", where: byUser });
  await tx.deleteMany({ model: "account", where: byUser });
  await tx.deleteMany({ model: "user", where: [{ field: "id", operator: "in", value: userIds }] });
}

export type UpsertResult = "ok" | "secret_required";

/**
 * Creates or replaces the provider. A changed issuer or client id is another
 * IdP registration, so the users of the old one go first (Better Auth state is
 * throwaway; platform-api keeps the lasting identities). The stored secret is
 * kept only while it goes to the same client at the same token endpoint.
 */
export async function upsertProvider(adapter: Adapter, providerId: string, input: ProviderInput): Promise<UpsertResult> {
  return adapter.transaction(async tx => {
    const existing = await findProvider(tx, providerId);
    const previous = existing && (JSON.parse(existing.oidcConfig) as StoredOIDCConfig);
    const sameClient =
      previous?.issuer === input.issuer && previous.clientId === input.clientId && previous.tokenEndpoint === input.tokenEndpoint;
    const clientSecret = input.clientSecret ?? (sameClient ? previous.clientSecret : undefined);
    if (!clientSecret) return "secret_required";
    const oidcConfig = {
      issuer: input.issuer,
      clientId: input.clientId,
      clientSecret,
      authorizationEndpoint: input.authorizationEndpoint,
      tokenEndpoint: input.tokenEndpoint,
      tokenEndpointAuthentication: "client_secret_basic",
      jwksEndpoint: input.jwksEndpoint,
      // userInfoEndpoint is accepted and not stored: Better Auth then reads the
      // profile from the ID token, so a token without email fails at the
      // callback, and email and email_verified come from one source.
      pkce: true,
      scopes: ["openid", "email", "profile"],
      // Off: user rows keep a made-up email; the hand-off reads the session.
      overrideUserInfo: false,
    };
    const row = { issuer: input.issuer, domain: input.domain, oidcConfig: JSON.stringify(oidcConfig) };
    if (!previous) {
      await tx.create({ model: "ssoProvider", data: { providerId, userId: OWNER_USER_ID, ...row } });
      return "ok";
    }
    // Row first: it takes the provider-row lock a sign-in callback also takes,
    // so no callback commits a user between the purge and the new issuer.
    await tx.update({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }], update: row });
    if (previous.issuer !== input.issuer || previous.clientId !== input.clientId) {
      await deleteProviderUsers(tx, providerId);
    }
    return "ok";
  });
}

/** Deletes the provider and its users. False when there was none. */
export async function deleteProvider(adapter: Adapter, providerId: string): Promise<boolean> {
  return adapter.transaction(async tx => {
    if (!(await findProvider(tx, providerId))) return false;
    await tx.delete({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }] }); // row lock first, as above
    await deleteProviderUsers(tx, providerId);
    return true;
  });
}

export async function providerExists(adapter: Adapter, providerId: string): Promise<boolean> {
  return (await findProvider(adapter, providerId)) !== null;
}
