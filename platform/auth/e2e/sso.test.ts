// Company sign-in end to end: the real dashboard, platform-api and the auth
// service, two orgs, each with its own Keycloak realm. Nothing between the
// three services is stubbed; only DNS is (api.py).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { decodeJwt } from "jose";
import type { Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { keycloakAdmin, unique } from "../test/keycloak.ts";
import {
  closeBrowser, closePages, continueWithSso, create, expectSignedOut, getJson, idpLogin, me, newPage, onDashboard, openBrowser, orgIds, setUpCompany, signedIn, ssoSignIn,
  status, type Company,
} from "./people.ts";
import { APP, AUTH, CLIENT, KEYCLOAK, MCP_RESOURCE, startStack, type Stack } from "./stack.ts";

const acmeIdp = keycloakAdmin(KEYCLOAK, "acme");
let stack: Stack | undefined;
let acme: Company;
let globex: Company;

beforeAll(async () => {
  await acmeIdp.createUser("alice", "alice@acme.example");
  await keycloakAdmin(KEYCLOAK, "globex").createUser("bob", "bob@globex.example");
  stack = await startStack();
  await openBrowser();
  acme = await setUpCompany(stack, "acme");
  globex = await setUpCompany(stack, "globex");
});
afterEach(() => closePages([acme.owner, globex.owner]));
afterAll(async () => {
  await closeBrowser();
  await stack?.close();
});

/** A new employee at acme's IdP. */
async function acmeEmployee(prefix: string) {
  const name = unique(prefix);
  return { name, sub: await acmeIdp.createUser(name, `${name}@acme.example`) };
}

interface Member {
  user_id: string;
  email: string;
  role: string;
}
const members = (company: Company) => getJson<Member[]>(company.owner, `/v1/orgs/${company.id}/members`);

test.each([
  ["alice", "acme"],
  ["bob", "globex"],
])("test_when_%s_signs_in_then_only_in_%s", async (username, company) => {
  const [own, other] = company === "acme" ? [acme, globex] : [globex, acme];
  const page = await signedIn(username, company);
  expect((await me(page)).email).toBe(`${username}@${company}.example`);
  // Their company's org and the personal org every user gets.
  const orgs = await orgIds(page);
  expect(orgs).toHaveLength(2);
  expect(orgs).toContain(own.id);
  expect(await status(page, "GET", `/v1/orgs/${own.id}`)).toBe(200);
  expect(await status(page, "GET", `/v1/orgs/${other.id}`)).toBe(403);
  // An SSO session lasts 8 h, not a password session's 7 days.
  const cookie = (await page.context().cookies()).find(c => c.name === "hexgate_session");
  const hours = (cookie!.expires - Date.now() / 1000) / 3600;
  expect(hours).toBeGreaterThan(7.9);
  expect(hours).toBeLessThanOrEqual(8);
});

test("test_when_company_has_no_sso_then_told_so_and_sent_to_no_idp", async () => {
  const page = await newPage();
  const idpRequests: string[] = [];
  page.on("request", r => r.url().startsWith(KEYCLOAK) && idpRequests.push(r.url()));
  await page.goto("/sign-in");
  await continueWithSso(page, "carol@unknown.example");
  await page.getByText("Your company has not set up SSO.").waitFor();
  expect(idpRequests).toEqual([]);
});

test.each([
  ["user", "bob@globex.example"],
  ["unused", "zed@globex.example"],
])("test_when_idp_asserts_another_companys_%s_email_then_refused", async (_, email) => {
  const bob = await me(await signedIn("bob", "globex"));
  const mallory = await acmeEmployee("mallory");
  await acmeIdp.updateUser(mallory.sub, { email, emailVerified: true });
  const page = await newPage();
  await ssoSignIn(page, mallory.name, "acme");
  await page.getByText("Your email domain is not allowed to sign in here.").waitFor();
  await expectSignedOut(page);
  expect((await members(acme)).map(m => m.email)).not.toContain(email);
  const others = (await members(globex)).filter(m => m.role === "member");
  expect(others).toMatchObject([{ user_id: bob.id, email: "bob@globex.example" }]);
});

test("test_when_idp_renames_the_email_then_same_user", async () => {
  const { name, sub } = await acmeEmployee("rename");
  const before = await me(await signedIn(name, "acme"));
  await acmeIdp.updateUser(sub, { email: `${name}-new@acme.example` });
  const page = await newPage();
  await ssoSignIn(page, name, "acme", `${name}-new@acme.example`);
  await onDashboard(page);
  expect((await me(page)).id).toBe(before.id);
  expect((await members(acme)).filter(m => m.email.startsWith(name))).toHaveLength(1);
});

test("test_when_not_the_owner_then_cannot_change_a_connection", async () => {
  const { name } = await acmeEmployee("eve");
  const page = await newPage();
  // Keep the auth service's own session, which its management routes would read.
  await page.route("**/api/auth/sign-out", route => route.abort());
  await ssoSignIn(page, name, "acme");
  await onDashboard(page);
  expect(await status(page, "GET", "/api/auth/hexgate/handoff-token")).toBe(200);

  const connection = await getJson<{ issuer: string; client_id: string; redirect_uri: string }>(acme.owner, `/v1/orgs/${acme.id}/sso`);
  const put = { issuer: connection.issuer, client_id: connection.client_id, domains: ["acme.example", "eve.example"] };
  expect(await status(page, "PUT", `/v1/orgs/${acme.id}/sso`, put)).toBe(403);
  const { id } = await me(page);
  expect(await status(acme.owner, "PATCH", `/v1/orgs/${acme.id}/members/${id}`, { role: "admin" })).toBe(200);
  for (const org of [acme, globex]) {
    expect(await status(page, "PUT", `/v1/orgs/${org.id}/sso`, put)).toBe(403);
    expect(await status(page, "DELETE", `/v1/orgs/${org.id}/sso`)).toBe(403);
  }
  // Better Auth's own management endpoints, past the proxy that also refuses them.
  const providerId = connection.redirect_uri.split("/").pop();
  for (const path of ["register", "update-provider", "delete-provider", "providers"]) {
    for (const method of ["GET", "HEAD", "POST"]) {
      const body = method === "POST" ? { providerId, domain: "eve.example" } : undefined;
      expect(await status(page, method, `${AUTH}/api/auth/sso/${path}`, body), `${method} ${path}`).toBe(404);
    }
  }
  expect(await getJson(acme.owner, `/v1/orgs/${acme.id}/sso`)).toEqual(connection);
});

test("test_when_member_removed_then_sign_in_does_not_bring_them_back", async () => {
  const { name } = await acmeEmployee("leaver");
  const page = await signedIn(name, "acme");
  const { id } = await me(page);
  expect(await orgIds(page)).toContain(acme.id);
  expect(await status(acme.owner, "DELETE", `/v1/orgs/${acme.id}/members/${id}`)).toBe(204);
  expect(await status(page, "GET", `/v1/orgs/${acme.id}`)).toBe(403);
  const again = await signedIn(name, "acme");
  expect((await me(again)).id).toBe(id);
  expect(await orgIds(again)).not.toContain(acme.id);
  expect(await status(again, "GET", `/v1/orgs/${acme.id}`)).toBe(403);
});

test("test_when_disabled_at_the_idp_then_no_new_sign_in", async () => {
  const { name, sub } = await acmeEmployee("disabled");
  await signedIn(name, "acme");
  await acmeIdp.updateUser(sub, { enabled: false });
  const page = await newPage();
  await ssoSignIn(page, name, "acme");
  await page.getByText("Account is disabled").waitFor();
  await expectSignedOut(page);
});

test("test_when_handoff_token_replayed_or_forged_then_refused", async () => {
  const page = await newPage();
  const exchange = page.waitForRequest("**/v1/auth/sso/exchange");
  await ssoSignIn(page, "alice", "acme");
  const { token } = (await exchange).postDataJSON() as { token: string };
  await onDashboard(page);

  const [header, , signature] = token.split(".");
  // A new id, so only the signature can refuse it.
  const forged = Buffer.from(JSON.stringify({ ...decodeJwt(token), jti: randomUUID() })).toString("base64url");
  for (const bad of [token, `${header}.${forged}.${signature}`]) {
    const thief = await newPage();
    const res = await thief.request.post("/v1/auth/sso/exchange", { data: { token: bad }, headers: { origin: APP } });
    expect(res.status()).toBe(400);
    expect(await res.json()).toEqual({ detail: { code: "sso_invalid_token" } });
    await expectSignedOut(thief);
  }
});

test("test_when_the_idp_answers_an_error_then_back_on_sign_in", async () => {
  const page = await newPage();
  await page.goto("/sign-in");
  await continueWithSso(page, "alice@acme.example");
  await page.waitForURL(url => url.origin === KEYCLOAK);
  // With no session at the IdP, prompt=none makes it answer login_required.
  await page.goto(`${page.url()}&prompt=none`);
  expect(page.url()).toBe(`${APP}/sign-in?error=sso_failed`);
  await page.getByText("Single sign-on failed.").waitFor();
  await expectSignedOut(page);
});

const mcpClient = { client_id: `${CLIENT}/client.json`, redirect_uri: `${CLIENT}/callback`, resource: MCP_RESOURCE };

/** The URL an MCP client opens in the browser to log in. */
function authorizationUrl(endpoint: string, verifier: string) {
  return `${endpoint}?${new URLSearchParams({
    response_type: "code",
    ...mcpClient,
    scope: "projects:read",
    state: "e2e-state",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  })}`;
}

/** What the client does with the redirect: the code for an access token. */
async function redeem(page: Page, endpoint: string, verifier: string): Promise<string> {
  const res = await page.request.post(endpoint, {
    form: {
      grant_type: "authorization_code",
      code: new URL(page.url()).searchParams.get("code")!,
      code_verifier: verifier,
      ...mcpClient,
    },
  });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

test("test_when_mcp_login_goes_through_sso_then_client_gets_the_ticked_project", async () => {
  const ticked = await create(globex.owner, `/v1/orgs/${globex.id}/projects`, { name: "ticked" });
  const unticked = await create(globex.owner, `/v1/orgs/${globex.id}/projects`, { name: "unticked" });
  const page = await newPage();
  const server = await getJson<{ authorization_endpoint: string; token_endpoint: string }>(page, "/.well-known/oauth-authorization-server");
  const verifier = randomBytes(32).toString("base64url");
  await page.goto(authorizationUrl(server.authorization_endpoint, verifier));
  await page.waitForURL(url => url.pathname === "/sign-in");
  await continueWithSso(page, "bob@globex.example");
  await idpLogin(page, "bob");

  await page.waitForURL(url => url.pathname === "/oauth/consent");
  await page.getByRole("checkbox", { name: "globex / ticked" }).check();
  await page.getByRole("button", { name: "Approve" }).click();
  await page.waitForURL(`${CLIENT}/callback?*`);
  expect(new URL(page.url()).searchParams.get("state")).toBe("e2e-state");

  const headers = { authorization: `Bearer ${await redeem(page, server.token_endpoint, verifier)}` };
  const read = async (id: string) => (await fetch(`${APP}/v1/projects/${id}`, { headers })).status;
  expect(await read(ticked)).toBe(200);
  expect(await read(unticked)).toBe(403);
});
