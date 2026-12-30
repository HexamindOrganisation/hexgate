import { APIError } from "better-auth/api";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { describeFailure, errorRedirectQuery, MAX_LINE } from "../src/callback.ts";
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

// The time the user has at the IdP: the callback is refused once the browser drops this cookie.
test("test_sign_in_state_cookie_happy_path", async () => {
  const start = await new Browser().postJson(`${ISSUER}/sign-in/sso`, signInBody("sso_ok"));
  const stateCookie = start.headers.getSetCookie().find(c => c.startsWith("better-auth.state="));
  expect(stateCookie).toContain("Max-Age=600;");
});

/** Starts a sign-in, then returns from the IdP with `error` params; gives the callback's Location and its log line. */
async function idpReturnsError(params: Record<string, string>, errorCallbackURL = SSO_FAILED) {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const browser = new Browser();
  const start = await browser.postJson(`${ISSUER}/sign-in/sso`, { ...signInBody("sso_ok"), errorCallbackURL });
  const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
  const res = await browser.fetch(`${ISSUER}/sso/callback/sso_ok?${new URLSearchParams({ ...params, state })}`);
  const lines = logged.mock.calls.filter(([prefix]) => prefix === "sso callback failed:").map(([, line]) => line as string);
  expect(lines).toHaveLength(1);
  expect(res.status).toBe(302);
  return { location: res.headers.get("location"), line: lines[0] };
}

// The most common real failure: the IdP sends the user back with an error. Its
// description is the IdP's (or the caller's) text, so it must not break the log line.
test("test_when_idp_returns_error_with_line_breaks_then_one_ascii_log_line", async () => {
  // Newline, CR, NEL, DEL, C1, line and paragraph separators, a bidi override.
  const description = "a\n\r\u0085\u007f\u009b\u2028\u2029\u202ehand-off refused: forged";
  const { location, line } = await idpReturnsError({ error: "access_denied", error_description: description });
  expect(location).toBe(SSO_FAILED);
  expect(line).toBe(String.raw`provider "sso_ok": "access_denied": "a\n\r\u0085\u007f\u009b\u2028\u2029\u202ehand-off refused: forged"`);
});

// The errorCallbackURL is the caller's: only its origin is checked, so it may repeat `error`.
test("test_when_error_url_repeats_error_then_log_line_bounded", async () => {
  const many = new URLSearchParams(Array.from({ length: 5_000 }, (_, i) => ["error", `e${i}`]));
  const { location, line } = await idpReturnsError({ error: "access_denied" }, `${APP}/sign-in?${many}`);
  expect(location).toBe(SSO_FAILED);
  expect(line.length).toBeLessThanOrEqual(MAX_LINE);
  expect(line).toMatch(/^provider "sso_ok": "e0": "e1": .* \+\d+ more$/);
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
  expect(line).toBe(`provider "p": "x": "${"d".repeat(1_000)}"...`);
});

// An Entra AADSTS description keeps its Trace ID, Correlation ID and Timestamp tail.
test("test_when_value_fits_then_logged_whole", () => {
  const description = "d".repeat(999);
  expect(describeFailure("p", new URLSearchParams({ error_description: description }))).toBe(`provider "p": "${description}"`);
});

test.each([
  ["many_values", new URLSearchParams(Array.from({ length: 100_000 }, (_, i) => ["error", `e${i}`])), "p"],
  ["escapes_that_grow", new URLSearchParams({ error: "\u2028".repeat(10_000) }), "p"],
  ["long_provider", new URLSearchParams({ error: "x" }), "\u2028".repeat(10_000)],
])("test_when_%s_then_line_within_cap", (_, query, providerId) => {
  const line = describeFailure(providerId, query);
  expect(line.length).toBeLessThanOrEqual(MAX_LINE);
  expect(line).toMatch(/^[\x20-\x7e]+$/);
});
