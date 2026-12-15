// Test harness: the service in-process on a fixed port (Keycloak's redirect
// URI names it), a Keycloak realm as the IdP, and a scripted browser that
// follows the real OIDC redirects with a cookie jar.
import { createServer } from "node:http";
import pg from "pg";
import { createAuth, type Auth } from "../src/auth.ts";
import { ensureOwnerUser } from "../src/internal.ts";
import { createHandler, migrate } from "../src/server.ts";

export const APP = "http://localhost:39100";
export const ISSUER = `${APP}/api/auth`;
export const KEYCLOAK = "http://localhost:38080";
export const IDP_ISSUER = `${KEYCLOAK}/realms/acme`;
const INTERNAL_TOKEN = "internal-test-token";
const OIDC = `${IDP_ISSUER}/protocol/openid-connect`;

export interface App {
  auth: Auth;
  close(): Promise<void>;
}

/** `trusted`: more test-only origins Better Auth may fetch from, besides Keycloak. */
export async function startApp(trusted: string[] = []): Promise<App> {
  const pool = new pg.Pool({ connectionString: "postgresql://hexgate_auth:local-test-password@127.0.0.1:35432/hexgate_auth" });
  const auth = createAuth({
    issuer: ISSUER,
    secret: "test-secret-test-secret-test-secret",
    pool,
    // The local Keycloak is on loopback, which Better Auth refuses unless trusted.
    extraTrustedOrigins: [KEYCLOAK, ...trusted],
  });
  await migrate(auth);
  await pool.query(`truncate "session", "account", "verification", "ssoProvider", "user" cascade`);
  await ensureOwnerUser((await auth.$context).adapter);
  const server = createServer(createHandler(auth, { issuer: ISSUER, internalToken: INTERNAL_TOKEN }));
  await new Promise<void>(resolve => server.listen(39100, "127.0.0.1", resolve));
  return {
    auth,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await pool.end();
    },
  };
}

export const unique = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 8)}`;

/** The internal PUT body for the acme realm with explicit endpoints, as platform-api sends it. */
export function acmeProvider(overrides: Record<string, unknown> = {}) {
  return {
    issuer: IDP_ISSUER,
    clientId: "hexgate",
    clientSecret: "hexgate-test-secret",
    authorizationEndpoint: `${OIDC}/auth`,
    tokenEndpoint: `${OIDC}/token`,
    jwksEndpoint: `${OIDC}/certs`,
    userInfoEndpoint: `${OIDC}/userinfo`,
    domain: "acme.example",
    ...overrides,
  };
}

export function internal(method: string, providerId: string, body?: unknown, authorization = `Bearer ${INTERNAL_TOKEN}`) {
  return fetch(`${APP}/internal/providers/${providerId}`, {
    method,
    headers: { authorization, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function signInBody(providerId: string) {
  return { providerId, callbackURL: `${APP}/sso/complete`, errorCallbackURL: `${APP}/sign-in?error=sso_failed` };
}

// ---- Keycloak admin (bootstrap admin, local fixture credentials) ----

let adminToken: { value: string; until: number } | null = null;

async function admin(path: string, method = "GET", body?: unknown) {
  if (!adminToken || Date.now() > adminToken.until) {
    const res = await fetch(`${KEYCLOAK}/realms/master/protocol/openid-connect/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: "admin-cli", username: "local-admin", password: "local-admin-password", grant_type: "password" }),
    });
    const token = (await res.json()) as { access_token: string; expires_in: number };
    adminToken = { value: token.access_token, until: Date.now() + (token.expires_in - 10) * 1000 };
  }
  const res = await fetch(`${KEYCLOAK}/admin/realms/acme${path}`, {
    method,
    headers: { authorization: `Bearer ${adminToken.value}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`keycloak ${method} ${path}: ${res.status} ${await res.text()}`);
  return res;
}

/** Creates a Keycloak user (password "fixture-password") and returns its id, the IdP `sub`. */
export async function createIdpUser(username: string, email: string, emailVerified = true): Promise<string> {
  const res = await admin("/users", "POST", {
    username, email, emailVerified, enabled: true, firstName: username, lastName: "Fixture",
    credentials: [{ type: "password", value: "fixture-password", temporary: false }],
  });
  return res.headers.get("location")!.split("/").pop()!;
}

export async function updateIdpUser(id: string, changes: Record<string, unknown>) {
  await admin(`/users/${id}`, "PUT", changes);
}

export async function deleteIdpUser(id: string) {
  await admin(`/users/${id}`, "DELETE");
}

// ---- Scripted browser ----

export class Browser {
  private jar = new Map<string, string>();

  async fetch(url: string, init: RequestInit = {}) {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, { ...init, redirect: "manual", headers: { ...init.headers, cookie } });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }

  postJson(url: string, body: unknown) {
    return this.fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: APP }, body: JSON.stringify(body) });
  }
}

/** Starts SSO for `providerId` and signs in at Keycloak; returns where the callback redirected. */
export async function signIn(browser: Browser, providerId: string, username: string): Promise<string> {
  const start = await browser.postJson(`${ISSUER}/sign-in/sso`, signInBody(providerId));
  if (start.status !== 200) throw new Error(`sign-in/sso: ${start.status} ${await start.text()}`);
  const { url } = (await start.json()) as { url: string };
  const form = await (await browser.fetch(url)).text();
  const action = form.match(/id="kc-form-login"[^>]*action="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
  if (!action) throw new Error("no Keycloak login form");
  const login = await browser.fetch(action, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password: "fixture-password" }),
  });
  const callback = await browser.fetch(login.headers.get("location") ?? "");
  return callback.headers.get("location") ?? "";
}

/** A new IdP user signed in through `providerId`: the browser holding the session, and the IdP `sub`. */
export async function signedIn(providerId: string, prefix: string, emailVerified = true) {
  const name = unique(prefix);
  const sub = await createIdpUser(name, `${name}@acme.example`, emailVerified);
  const browser = new Browser();
  const landed = await signIn(browser, providerId, name);
  return { browser, name, sub, landed };
}

export function handoffToken(browser: Browser) {
  return browser.fetch(`${ISSUER}/hexgate/handoff-token`);
}

/** The Better Auth user id behind an IdP `sub` at `providerId` (stored emails are made up, so look up by account). */
export async function userIdFor(app: App, providerId: string, sub: string): Promise<string | undefined> {
  const { adapter } = await app.auth.$context;
  const account = await adapter.findOne<{ userId: string }>({
    model: "account",
    where: [{ field: "providerId", value: providerId }, { field: "accountId", value: sub }],
  });
  return account?.userId;
}
