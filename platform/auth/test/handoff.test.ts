import { createLocalJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { claimsFromIdToken } from "../src/claims.ts";
import { HANDOFF_AUDIENCE } from "../src/handoff.ts";
import { APP, acmeProvider, Browser, handoffToken, IDP_ISSUER, internal, signIn, signedIn, startApp, updateIdpUser, userIdFor, type App } from "./harness.ts";

let app: App;
let jwks: JWTVerifyGetKey;
beforeAll(async () => {
  app = await startApp();
  expect((await internal("PUT", "sso_handoff", acmeProvider())).status).toBe(204);
  jwks = createLocalJWKSet(await app.auth.api.getJwks());
});
afterAll(() => app.close());

// platform-api pins both: the public base URL + /api/auth, and the hand-off audience.
const PINNED = { issuer: "http://localhost:39100/api/auth", audience: HANDOFF_AUDIENCE, algorithms: ["EdDSA"] };

async function claimsOf(browser: Browser) {
  const res = await handoffToken(browser);
  expect(res.status).toBe(200);
  const { token } = (await res.json()) as { token: string };
  return (await jwtVerify(token, jwks, PINNED)).payload;
}

test("test_handoff_token_happy_path", async () => {
  const { browser, name, sub, landed } = await signedIn("sso_handoff", "Alice");
  expect(landed).toBe(`${APP}/sso/complete`);
  const claims = await claimsOf(browser);
  expect(claims).toEqual({
    iss: PINNED.issuer,
    aud: HANDOFF_AUDIENCE,
    iat: expect.any(Number),
    exp: (claims.iat as number) + 60,
    jti: expect.any(String),
    provider_id: "sso_handoff",
    idp_iss: IDP_ISSUER,
    idp_sub: sub,
    email: `${name.toLowerCase()}@acme.example`,
    email_verified: true,
  });
  expect((await claimsOf(browser)).jti).not.toBe(claims.jti);
});

test("test_when_idp_email_unverified_then_email_verified_false", async () => {
  const { browser } = await signedIn("sso_handoff", "una", false);
  expect((await claimsOf(browser)).email_verified).toBe(false);
});

// The stored user keeps its made-up email; the hand-off carries the ID token's.
test("test_when_idp_renames_user_then_next_handoff_carries_new_email", async () => {
  const { name, sub } = await signedIn("sso_handoff", "ren");
  await updateIdpUser(sub, { email: `${name}.renamed@acme.example`, emailVerified: false });
  const browser = new Browser();
  await signIn(browser, "sso_handoff", name);
  expect(await claimsOf(browser)).toMatchObject({ idp_sub: sub, email: `${name}.renamed@acme.example`, email_verified: false });
  await updateIdpUser(sub, { emailVerified: true });
  const again = new Browser();
  await signIn(again, "sso_handoff", name);
  expect(await claimsOf(again)).toMatchObject({ idp_sub: sub, email: `${name}.renamed@acme.example`, email_verified: true });
});

// The earlier session keeps its own sign-in's email and flag, never the later
// sign-in's email under the earlier one's verified flag.
test("test_when_later_sign_in_renames_user_then_earlier_session_keeps_its_own_email", async () => {
  const { browser: first, name, sub } = await signedIn("sso_handoff", "two");
  const taken = `${name}.taken@acme.example`;
  await updateIdpUser(sub, { email: taken, emailVerified: false });
  await signIn(new Browser(), "sso_handoff", name);
  expect(await claimsOf(first)).toMatchObject({ idp_sub: sub, email: `${name}@acme.example`, email_verified: true });
});

const idToken = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

test.each([
  ["verified", { email: "A@Acme.Example", email_verified: true }, { idpEmail: "a@acme.example", idpEmailVerified: true }],
  ["verified_as_string_true", { email: "a@acme.example", email_verified: "true" }, { idpEmail: "a@acme.example", idpEmailVerified: true }],
  ["not_verified", { email: "a@acme.example", email_verified: false }, { idpEmail: "a@acme.example", idpEmailVerified: false }],
  ["both_absent", { email: "a@acme.example" }, { idpEmail: "a@acme.example", idpEmailVerified: false }],
  ["verified_and_xms_edov_false", { email: "a@acme.example", email_verified: true, xms_edov: false }, { idpEmail: "a@acme.example", idpEmailVerified: true }],
  ["not_verified_and_xms_edov_true", { email: "a@acme.example", email_verified: false, xms_edov: true }, { idpEmail: "a@acme.example", idpEmailVerified: false }],
  ["only_xms_edov_true", { email: "a@acme.example", xms_edov: true }, { idpEmail: "a@acme.example", idpEmailVerified: true }],
  ["only_xms_edov_false", { email: "a@acme.example", xms_edov: false }, { idpEmail: "a@acme.example", idpEmailVerified: false }],
  ["only_xms_edov_string_true", { email: "a@acme.example", xms_edov: "true" }, { idpEmail: "a@acme.example", idpEmailVerified: false }],
  ["no_email", { email_verified: true }, { idpEmailVerified: true }],
  ["iss_and_sub", { iss: IDP_ISSUER, sub: "s-1" }, { idpIss: IDP_ISSUER, idpSub: "s-1", idpEmailVerified: false }],
])("test_when_id_token_%s_then_claims_as_expected", (_, claims, expected) => {
  expect(claimsFromIdToken(idToken(claims))).toEqual(expected);
});

// An owner points the connection at another org's issuer while the hand-off is
// being minted: the token must keep the issuer that vouched for its sub, so
// platform-api sees it differs from the connection's and refuses it.
test("test_when_issuer_changes_during_handoff_then_token_keeps_sign_in_issuer", async () => {
  expect((await internal("PUT", "sso_swap", acmeProvider())).status).toBe(204);
  const { browser, sub } = await signedIn("sso_swap", "swap");
  const { adapter, internalAdapter } = await app.auth.$context;
  const victimIssuer = "https://idp.victim.example";
  const findAccounts = internalAdapter.findAccounts.bind(internalAdapter);
  const spy = vi.spyOn(internalAdapter, "findAccounts").mockImplementationOnce(async userId => {
    const accounts = await findAccounts(userId);
    expect((await internal("PUT", "sso_swap", acmeProvider({ issuer: victimIssuer }))).status).toBe(204);
    return accounts;
  });
  try {
    expect(await claimsOf(browser)).toMatchObject({ provider_id: "sso_swap", idp_iss: IDP_ISSUER, idp_sub: sub });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
  const provider = await adapter.findOne<{ issuer: string }>({ model: "ssoProvider", where: [{ field: "providerId", value: "sso_swap" }] });
  expect(provider?.issuer).toBe(victimIssuer);
});

// The provider row alone changes, so the session outlives it.
test("test_when_issuer_changes_while_session_live_then_token_keeps_sign_in_issuer", async () => {
  expect((await internal("PUT", "sso_live", acmeProvider())).status).toBe(204);
  const { browser, sub } = await signedIn("sso_live", "live");
  const { adapter } = await app.auth.$context;
  await adapter.update({ model: "ssoProvider", where: [{ field: "providerId", value: "sso_live" }], update: { issuer: "https://idp.victim.example" } });
  expect(await claimsOf(browser)).toMatchObject({ idp_iss: IDP_ISSUER, idp_sub: sub });
});

// The callback refuses a token without email, iss or sub first; this is the
// hand-off's own backstop, and its log line names the provider.
test.each([
  ["idpEmail", "ID token has no email claim"],
  ["idpIss", "session has no ID token iss or sub"],
  ["idpSub", "session has no ID token iss or sub"],
])("test_when_session_has_no_%s_then_handoff_refused_and_logged", async (field, reason) => {
  const { browser, sub } = await signedIn("sso_handoff", "noid");
  const { adapter } = await app.auth.$context;
  const userId = await userIdFor(app, "sso_handoff", sub);
  await adapter.updateMany({ model: "session", where: [{ field: "userId", value: userId! }], update: { [field]: null } });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await handoffToken(browser)).status).toBe(500);
  expect(logged).toHaveBeenCalledWith("hand-off refused:", `provider sso_handoff: ${reason}`);
  logged.mockRestore();
});

test("test_when_jwt_signed_without_audience_then_not_the_handoff_audience", async () => {
  const { token } = await app.auth.api.signJWT({ body: { payload: { sub: "x" } } });
  expect(decodeJwt(token).aud).not.toBe(HANDOFF_AUDIENCE);
});

test("test_when_no_session_then_handoff_401", async () => {
  expect((await handoffToken(new Browser())).status).toBe(401);
});

test("test_when_user_has_two_accounts_then_handoff_refused", async () => {
  const { browser, sub } = await signedIn("sso_handoff", "two");
  const { adapter } = await app.auth.$context;
  const now = new Date();
  await adapter.create({ model: "account", data: { userId: (await userIdFor(app, "sso_handoff", sub))!, providerId: "sso_other", accountId: "x", createdAt: now, updatedAt: now } });
  expect((await handoffToken(browser)).status).toBe(500);
});
