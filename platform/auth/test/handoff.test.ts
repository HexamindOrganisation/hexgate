import { createLocalJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";
import { afterAll, beforeAll, expect, test } from "vitest";
import { idTokenVouchesFor } from "../src/claims.ts";
import { HANDOFF_AUDIENCE } from "../src/handoff.ts";
import { APP, acmeProvider, Browser, handoffToken, IDP_ISSUER, internal, signIn, signedIn, startApp, updateIdpUser, type App } from "./harness.ts";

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

// Without overrideUserInfo, Better Auth keeps the email of the first sign-in.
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
  ["verified_same_email", { email: "a@acme.example", email_verified: true }, true],
  ["verified_as_string_true", { email: "a@acme.example", email_verified: "true" }, true],
  ["verified_case_only_difference", { email: "A@Acme.Example", email_verified: true }, true],
  ["verified_another_email", { email: "b@acme.example", email_verified: true }, false],
  ["verified_no_email", { email_verified: true }, false],
  ["not_verified", { email: "a@acme.example", email_verified: false }, false],
  ["claim_absent", { email: "a@acme.example" }, false],
  ["verified_and_xms_edov_false", { email: "a@acme.example", email_verified: true, xms_edov: false }, true],
  ["not_verified_and_xms_edov_true", { email: "a@acme.example", email_verified: false, xms_edov: true }, false],
  ["only_xms_edov_true", { email: "a@acme.example", xms_edov: true }, true],
  ["only_xms_edov_false", { email: "a@acme.example", xms_edov: false }, false],
  ["only_xms_edov_string_true", { email: "a@acme.example", xms_edov: "true" }, false],
  ["only_xms_edov_true_another_email", { email: "b@acme.example", xms_edov: true }, false],
])("test_when_id_token_%s_then_vouches_as_expected", (_, claims, expected) => {
  expect(idTokenVouchesFor(idToken(claims), "a@acme.example")).toBe(expected);
});

test("test_when_jwt_signed_without_audience_then_not_the_handoff_audience", async () => {
  const { token } = await app.auth.api.signJWT({ body: { payload: { sub: "x" } } });
  expect(decodeJwt(token).aud).not.toBe(HANDOFF_AUDIENCE);
});

test("test_when_no_session_then_handoff_401", async () => {
  expect((await handoffToken(new Browser())).status).toBe(401);
});

test("test_when_user_has_two_accounts_then_handoff_refused", async () => {
  const { browser, name } = await signedIn("sso_handoff", "two");
  const { adapter, internalAdapter } = await app.auth.$context;
  const found = await internalAdapter.findUserByEmail(`${name}@acme.example`);
  const now = new Date();
  await adapter.create({ model: "account", data: { userId: found!.user.id, providerId: "sso_other", accountId: "x", createdAt: now, updatedAt: now } });
  expect((await handoffToken(browser)).status).toBe(500);
});
