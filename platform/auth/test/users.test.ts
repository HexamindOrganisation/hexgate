// Better Auth users are throwaway. One left behind still matches a later
// sign-in by email, and with account linking off that sign-in is refused.
import { afterAll, beforeAll, expect, test } from "vitest";
import { OWNER_USER_ID } from "../src/internal.ts";
import { sweepStaleUsers } from "../src/users.ts";
import {
  APP, acmeProvider, Browser, createIdpUser, deleteIdpUser, handoffToken, internal, ISSUER, signIn, signedIn, startApp, type App,
} from "./harness.ts";

let app: App;
beforeAll(async () => {
  app = await startApp();
  await internal("PUT", "sso_users", acmeProvider());
  await internal("PUT", "sso_users_other", acmeProvider());
});
afterAll(() => app.close());

/** Makes the user look as it would after its session expired, past the sweep's grace period. */
async function age(email: string) {
  const { adapter, internalAdapter } = await app.auth.$context;
  const { user } = (await internalAdapter.findUserByEmail(email))!;
  const past = new Date(Date.now() - 10 * 60 * 1000);
  await adapter.updateMany({ model: "session", where: [{ field: "userId", value: user.id }], update: { expiresAt: past } });
  await adapter.update({ model: "user", where: [{ field: "id", value: user.id }], update: { createdAt: past } });
  return user.id;
}

async function userIds() {
  const { adapter } = await app.auth.$context;
  return (await adapter.findMany<{ id: string }>({ model: "user" })).map(u => u.id);
}

test("test_when_idp_recreates_user_with_same_email_then_new_user_signs_in", async () => {
  const first = await signedIn("sso_users", "rec");
  await age(`${first.name}@acme.example`);
  await deleteIdpUser(first.sub);
  const sub = await createIdpUser(first.name, `${first.name}@acme.example`);
  const browser = new Browser();
  expect(await signIn(browser, "sso_users", first.name)).toBe(`${APP}/sso/complete`);
  const { token } = (await (await handoffToken(browser)).json()) as { token: string };
  expect(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).idp_sub).toBe(sub);
});

test("test_when_another_providers_stale_user_holds_the_email_then_sign_in_works", async () => {
  const first = await signedIn("sso_users_other", "hold");
  await age(`${first.name}@acme.example`);
  expect(await signIn(new Browser(), "sso_users", first.name)).toBe(`${APP}/sso/complete`);
});

test("test_sweep_keeps_owner_live_and_fresh_users", async () => {
  const { adapter } = await app.auth.$context;
  const live = await signedIn("sso_users", "live");
  // Old enough to sweep, but its session is live: kept on that ground alone.
  await adapter.updateMany({ model: "user", where: [{ field: "email", value: `${live.name}@acme.example` }], update: { createdAt: new Date(0) } });
  const stale = await signedIn("sso_users", "stale");
  const staleId = await age(`${stale.name}@acme.example`);
  const now = new Date();
  // Mid-sign-in: the user row exists, its session not yet.
  const fresh = await adapter.create<Record<string, unknown>, { id: string }>({
    model: "user",
    data: { email: "fresh@acme.example", name: "fresh", emailVerified: false, createdAt: now, updatedAt: now },
  });
  await sweepStaleUsers(adapter, [OWNER_USER_ID]);
  const ids = await userIds();
  expect(ids).not.toContain(staleId);
  expect(await adapter.findMany({ model: "account", where: [{ field: "userId", value: staleId }] })).toEqual([]);
  expect(ids).toEqual(expect.arrayContaining([OWNER_USER_ID, fresh.id]));
  expect((await handoffToken(live.browser)).status).toBe(200);
});

test("test_when_callback_has_no_state_then_lands_on_dashboard_sign_in", async () => {
  const res = await new Browser().fetch(`${ISSUER}/sso/callback/sso_users?code=x&state=unknown`);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toMatch(new RegExp(`^${APP}/sign-in\\?error=sso_failed`));
});
