// Better Auth users store a made-up email, so a returning person is found by
// account (provider + sub) and no email held by another user can refuse them.
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  APP, acmeProvider, Browser, createIdpUser, deleteIdpUser, handoffToken, internal, ISSUER, signIn, signedIn, startApp, userIdFor, type App,
} from "./harness.ts";

let app: App;
beforeAll(async () => {
  app = await startApp();
  await internal("PUT", "sso_users", acmeProvider());
  await internal("PUT", "sso_users_other", acmeProvider());
});
afterAll(() => app.close());

async function handoffClaims(browser: Browser) {
  const { token } = (await (await handoffToken(browser)).json()) as { token: string };
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
}

async function rows(model: string, field: string, value: string) {
  const { adapter } = await app.auth.$context;
  return adapter.findMany({ model, where: [{ field, value }] });
}

test("test_stored_user_email_is_made_up", async () => {
  const { name, sub } = await signedIn("sso_users", "syn");
  const [user] = (await rows("user", "id", (await userIdFor(app, "sso_users", sub))!)) as { email: string }[];
  expect(user.email).toMatch(/^[0-9a-f-]{36}@sso\.invalid$/);
  expect(user.email).not.toContain(name);
});

test("test_when_same_idp_user_signs_in_twice_then_one_user_and_one_account", async () => {
  const { browser, name, sub } = await signedIn("sso_users", "twice");
  const again = new Browser();
  expect(await signIn(again, "sso_users", name)).toBe(`${APP}/sso/complete`);
  const accounts = (await rows("account", "accountId", sub)) as { userId: string }[];
  expect(accounts).toHaveLength(1);
  expect(await rows("user", "id", accounts[0].userId)).toHaveLength(1);
  expect((await rows("session", "userId", accounts[0].userId)).length).toBe(2);
  expect((await handoffClaims(again)).idp_sub).toBe(sub);
  expect((await handoffClaims(browser)).idp_sub).toBe(sub);
});

test("test_after_sign_in_account_holds_no_idp_tokens", async () => {
  const { browser, name, sub } = await signedIn("sso_users", "tok");
  const blank = { idToken: null, accessToken: null, refreshToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };
  expect((await rows("account", "accountId", sub))[0]).toMatchObject(blank);
  expect((await handoffClaims(browser)).email).toBe(`${name}@acme.example`);
  const again = new Browser();
  expect(await signIn(again, "sso_users", name)).toBe(`${APP}/sso/complete`);
  expect((await rows("account", "accountId", sub))[0]).toMatchObject(blank);
  expect((await handoffClaims(again)).email).toBe(`${name}@acme.example`);
});

// Another company's IdP user who sets the victim's address on themselves, and
// signs in twice: a returning sign-in must not rewrite the stored email.
test("test_when_another_providers_user_has_the_email_then_both_sign_in", async () => {
  const { name, sub } = await signedIn("sso_users_other", "held");
  expect(await signIn(new Browser(), "sso_users_other", name)).toBe(`${APP}/sso/complete`);
  const victim = new Browser();
  expect(await signIn(victim, "sso_users", name)).toBe(`${APP}/sso/complete`);
  expect(await handoffClaims(victim)).toMatchObject({ provider_id: "sso_users", idp_sub: sub, email: `${name}@acme.example` });
  expect(await userIdFor(app, "sso_users", sub)).not.toBe(await userIdFor(app, "sso_users_other", sub));
  expect(await signIn(new Browser(), "sso_users_other", name)).toBe(`${APP}/sso/complete`);
});

test("test_when_idp_recreates_user_with_same_email_then_new_user_signs_in", async () => {
  const first = await signedIn("sso_users", "rec");
  await deleteIdpUser(first.sub);
  const sub = await createIdpUser(first.name, `${first.name}@acme.example`);
  const browser = new Browser();
  expect(await signIn(browser, "sso_users", first.name)).toBe(`${APP}/sso/complete`);
  expect((await handoffClaims(browser)).idp_sub).toBe(sub);
});

test("test_when_callback_has_no_state_then_lands_on_dashboard_sign_in", async () => {
  const res = await new Browser().fetch(`${ISSUER}/sso/callback/sso_users?code=x&state=unknown`);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toMatch(new RegExp(`^${APP}/sign-in\\?error=sso_failed`));
});
