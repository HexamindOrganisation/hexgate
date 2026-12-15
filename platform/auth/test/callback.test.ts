import { APIError } from "better-auth/api";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { describeFailure, errorRedirectQuery } from "../src/callback.ts";
import { acmeProvider, APP, Browser, createIdpUser, internal, ISSUER, signIn, signInBody, startApp, unique, type App } from "./harness.ts";

// Two token endpoints an attacker could point a provider at: nothing listens
// on the first; the second answers plain HTTP that is not OAuth. Both are
// trusted here, so the fetch is really made and fails in two different ways.
const CLOSED = "http://localhost:39101";
const PLAIN_PORT = 39102;
const PLAIN = `http://localhost:${PLAIN_PORT}`;
const SSO_FAILED = `${APP}/sign-in?error=sso_failed`;

let app: App;
let plain: Server;
beforeAll(async () => {
  plain = createServer((_, res) => res.writeHead(404, { "content-type": "text/html" }).end("<h1>nginx: not found</h1>"));
  await new Promise<void>(resolve => plain.listen(PLAIN_PORT, "127.0.0.1", resolve));
  app = await startApp([CLOSED, PLAIN]);
  expect((await internal("PUT", "sso_ok", acmeProvider())).status).toBe(204);
  expect((await internal("PUT", "sso_closed", acmeProvider({ tokenEndpoint: `${CLOSED}/token` }))).status).toBe(204);
  expect((await internal("PUT", "sso_plain", acmeProvider({ tokenEndpoint: `${PLAIN}/token` }))).status).toBe(204);
});
afterEach(() => vi.restoreAllMocks());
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
  // The log keeps what the redirect no longer says, and the two failures differ there.
  expect(logged).toHaveBeenCalledWith("sso callback failed:", 'provider "sso_closed": "invalid_provider": "fetch failed"');
  expect(logged).toHaveBeenCalledWith("sso callback failed:", 'provider "sso_plain": "invalid_provider": "Not Found"');
});

// The most common real failure: the IdP sends the user back with an error. Its
// description is the IdP's (or the caller's) text, so it must not break the log line.
test("test_when_idp_returns_error_with_newline_then_one_quoted_log_line", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const browser = new Browser();
  const start = await browser.postJson(`${ISSUER}/sign-in/sso`, signInBody("sso_ok"));
  const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
  const query = new URLSearchParams({ error: "access_denied", error_description: "a\nhand-off refused: forged", state });
  const res = await browser.fetch(`${ISSUER}/sso/callback/sso_ok?${query}`);
  expect(res.headers.get("location")).toBe(SSO_FAILED);
  expect(logged).toHaveBeenCalledWith("sso callback failed:", 'provider "sso_ok": "access_denied": "a\\nhand-off refused: forged"');
});

test("test_when_sign_in_succeeds_then_location_untouched", async () => {
  expect(await callbackLocation("sso_ok")).toBe(`${APP}/sso/complete`);
});

const redirect = (location: string) => new APIError("FOUND", undefined, { location });

test.each([
  ["absolute", redirect("https://app.example/sign-in?error=x&error_description=y"), "error=x&error_description=y"],
  ["relative", redirect("/error?error=x"), "error=x"],
  ["success", redirect("https://app.example/sso/complete"), null],
  ["no_location", new APIError("BAD_REQUEST"), null],
  ["not_an_error", { url: "https://app.example/?error=x" }, null],
])("test_when_returned_%s_then_error_query_as_expected", (_, returned, expected) => {
  expect(errorRedirectQuery(returned)?.toString() ?? null).toBe(expected);
});

test("test_when_value_is_long_then_log_keeps_only_its_start", () => {
  const line = describeFailure("p", new URLSearchParams({ error: "x", error_description: "d".repeat(10_000) }));
  expect(line).toBe(`provider "p": "x": "${"d".repeat(200)}"…`);
});
