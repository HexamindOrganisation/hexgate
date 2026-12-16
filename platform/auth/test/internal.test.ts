import { afterAll, beforeAll, expect, test } from "vitest";
import { bearerMatches, OWNER_USER_ID } from "../src/internal.ts";
import { APP, acmeProvider, Browser, handoffToken, IDP_ISSUER, internal, signIn, signedIn, startApp, userIdFor, type App } from "./harness.ts";

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(() => app.close());

async function betterAuthUserIds(): Promise<string[]> {
  const { adapter } = await app.auth.$context;
  return (await adapter.findMany<{ id: string }>({ model: "user" })).map(u => u.id);
}

async function storedConfig(providerId: string) {
  const { adapter } = await app.auth.$context;
  const row = await adapter.findOne<{ oidcConfig: string }>({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }] });
  return JSON.parse(row!.oidcConfig) as Record<string, unknown>;
}

test.each([
  ["no bearer", ""],
  ["a wrong bearer", "Bearer nope"],
  ["the token without Bearer", "internal-test-token"],
])("test_when_internal_route_has_%s_then_401", async (_, header) => {
  for (const method of ["GET", "PUT", "DELETE"]) {
    const res = await internal(method, "sso_x", method === "PUT" ? acmeProvider() : undefined, header);
    expect(res.status).toBe(401);
  }
  expect((await internal("GET", "sso_x")).status).toBe(404);
});

test("test_bearer_matches_happy_path", () => {
  expect(bearerMatches("Bearer t0k", "t0k")).toBe(true);
});

test("test_when_bearer_has_trailing_space_then_no_match", () => {
  expect(bearerMatches("Bearer t0k ", "t0k")).toBe(false);
});

// A stubbed registry would pass a broken registration: only a real sign-in proves the row works.
test("test_internal_put_happy_path", async () => {
  expect((await internal("PUT", "sso_put", acmeProvider())).status).toBe(204);
  expect((await internal("GET", "sso_put")).status).toBe(200);
  const { browser, landed } = await signedIn("sso_put", "put");
  expect(landed).toBe(`${APP}/sso/complete`);
  expect((await handoffToken(browser)).status).toBe(200);
});

test("test_when_put_creates_without_secret_then_400", async () => {
  expect((await internal("PUT", "sso_nosecret", acmeProvider({ clientSecret: undefined }))).status).toBe(400);
  expect((await internal("GET", "sso_nosecret")).status).toBe(404);
});

test.each([
  ["a missing endpoint", { jwksEndpoint: undefined }],
  ["a non-string secret", { clientSecret: 42 }],
])("test_when_put_body_has_%s_then_400", async (_, overrides) => {
  expect((await internal("PUT", "sso_bad", acmeProvider(overrides))).status).toBe(400);
});

// The stored secret never goes to another client or token endpoint.
test.each([
  ["issuer", { issuer: `${IDP_ISSUER}-moved` }],
  ["client_id", { clientId: "hexgate-2" }],
  ["token_endpoint", { tokenEndpoint: `${IDP_ISSUER}/protocol/openid-connect/token-moved` }],
])("test_when_put_changes_%s_without_secret_then_secret_required", async (_, change) => {
  await internal("PUT", "sso_move", acmeProvider());
  const res = await internal("PUT", "sso_move", acmeProvider({ ...change, clientSecret: undefined }));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ code: "secret_required" });
  expect(await storedConfig("sso_move")).toMatchObject({ clientId: "hexgate", issuer: IDP_ISSUER });
});

test("test_when_put_has_userinfo_endpoint_then_not_stored", async () => {
  expect((await internal("PUT", "sso_noui", acmeProvider())).status).toBe(204);
  expect(await storedConfig("sso_noui")).not.toHaveProperty("userInfoEndpoint");
});

test("test_when_put_omits_secret_on_update_then_stored_secret_kept", async () => {
  await internal("PUT", "sso_keep", acmeProvider());
  expect((await internal("PUT", "sso_keep", acmeProvider({ clientSecret: undefined }))).status).toBe(204);
  expect((await signedIn("sso_keep", "keep")).landed).toBe(`${APP}/sso/complete`);
});

// Each purge removes only its own provider's users: the owner of every
// provider row and another provider's users survive it.
test("test_when_client_id_changes_then_only_that_providers_users_go", async () => {
  await internal("PUT", "sso_cid", acmeProvider());
  await internal("PUT", "sso_bystander", acmeProvider());
  const changed = await signedIn("sso_cid", "cid");
  const bystander = await signedIn("sso_bystander", "bys");
  const changedId = await userIdFor(app, "sso_cid", changed.sub);
  expect(changedId).toBeDefined();
  // Another client of the same realm: a new registration at the same IdP.
  await internal("PUT", "sso_cid", acmeProvider({ clientId: "hexgate-2", clientSecret: "hexgate-test-secret-2" }));
  const ids = await betterAuthUserIds();
  expect(ids).not.toContain(changedId);
  expect(ids).toEqual(expect.arrayContaining([OWNER_USER_ID, await userIdFor(app, "sso_bystander", bystander.sub)]));
  const browser = new Browser();
  expect(await signIn(browser, "sso_cid", changed.name)).toBe(`${APP}/sso/complete`);
  expect((await handoffToken(browser)).status).toBe(200);
  expect((await handoffToken(bystander.browser)).status).toBe(200);
});

test("test_when_deleted_then_only_its_users_go_and_put_again_signs_in", async () => {
  await internal("PUT", "sso_del", acmeProvider());
  await internal("PUT", "sso_stays", acmeProvider());
  const before = await signedIn("sso_del", "del");
  const stays = await signedIn("sso_stays", "sty");
  expect((await internal("DELETE", "sso_del")).status).toBe(204);
  expect((await internal("DELETE", "sso_del")).status).toBe(404);
  expect((await handoffToken(before.browser)).status).toBe(401);
  expect(await betterAuthUserIds()).toContain(OWNER_USER_ID);
  expect((await handoffToken(stays.browser)).status).toBe(200);
  await internal("PUT", "sso_del", acmeProvider());
  const browser = new Browser();
  expect(await signIn(browser, "sso_del", before.name)).toBe(`${APP}/sso/complete`);
});
