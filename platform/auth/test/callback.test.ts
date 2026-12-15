import { APIError } from "better-auth/api";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { errorRedirectQuery } from "../src/callback.ts";
import { acmeProvider, APP, Browser, createIdpUser, internal, ISSUER, signIn, startApp, unique, type App } from "./harness.ts";

// Two token endpoints an attacker could point a provider at: nothing listens
// on the first; the second answers plain HTTP that is not OAuth. Both are
// trusted here, so the fetch is really made and fails in two different ways.
const CLOSED = "http://localhost:39101";
const PLAIN = "http://localhost:39102";
const SSO_FAILED = `${APP}/sign-in?error=sso_failed`;

let app: App;
let plain: Server;
beforeAll(async () => {
  plain = createServer((_, res) => res.writeHead(404, { "content-type": "text/html" }).end("<h1>nginx: not found</h1>"));
  await new Promise<void>(resolve => plain.listen(39102, "127.0.0.1", resolve));
  app = await startApp([CLOSED, PLAIN]);
  expect((await internal("PUT", "sso_ok", acmeProvider())).status).toBe(204);
  expect((await internal("PUT", "sso_closed", acmeProvider({ tokenEndpoint: `${CLOSED}/token` }))).status).toBe(204);
  expect((await internal("PUT", "sso_plain", acmeProvider({ tokenEndpoint: `${PLAIN}/token` }))).status).toBe(204);
});
afterAll(async () => {
  await app.close();
  await new Promise(resolve => plain.close(resolve));
});

async function callbackLocation(providerId: string) {
  const name = unique("cb");
  await createIdpUser(name, `${name}@acme.example`);
  return signIn(new Browser(), providerId, name);
}

test("test_when_token_endpoint_closed_or_plain_http_then_identical_location", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const closed = await callbackLocation("sso_closed");
  const plainHttp = await callbackLocation("sso_plain");
  expect(closed).toBe(SSO_FAILED);
  expect(plainHttp).toBe(SSO_FAILED);
  // The log keeps what the redirect no longer says.
  expect(logged).toHaveBeenCalledWith("sso callback failed:", expect.stringMatching(/^provider sso_closed: invalid_provider: .+/));
  expect(logged).toHaveBeenCalledWith("sso callback failed:", expect.stringMatching(/^provider sso_plain: invalid_provider: .+/));
  logged.mockRestore();
});

// Better Auth appends `error=state_mismatch` to the configured error URL here.
test("test_when_state_unknown_then_only_sso_failed", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await new Browser().fetch(`${ISSUER}/sso/callback/sso_ok?code=x&state=unknown`);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(SSO_FAILED);
  expect(logged).toHaveBeenCalledWith("sso callback failed:", "provider sso_ok: state_mismatch");
  logged.mockRestore();
});

test("test_when_sign_in_succeeds_then_location_untouched", async () => {
  expect(await callbackLocation("sso_ok")).toBe(`${APP}/sso/complete`);
});

const redirect = (location: string) => new APIError("FOUND", undefined, { location });

test.each([
  ["absolute", "https://app.example/sign-in?error=x&error_description=y", "error=x&error_description=y"],
  ["relative", "/error?error=x", "error=x"],
  ["success", "https://app.example/sso/complete", null],
  ["no_location", new APIError("BAD_REQUEST"), null],
  ["not_an_error", { url: "https://app.example/?error=x" }, null],
])("test_when_returned_%s_then_error_query_as_expected", (_, returned, expected) => {
  const value = typeof returned === "string" ? redirect(returned) : returned;
  expect(errorRedirectQuery(value)?.toString() ?? null).toBe(expected);
});
