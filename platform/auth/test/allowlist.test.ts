import { request } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { signInAllowed } from "../src/allowlist.ts";
import { createAuth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { APP, acmeProvider, Browser, internal, ISSUER, signInBody, startApp, type App } from "./harness.ts";

let app: App;
beforeAll(async () => {
  app = await startApp();
  await internal("PUT", "sso_allow", acmeProvider());
});
afterAll(() => app.close());

const CLOSED = [
  "/sso/register", "/sso/update-provider", "/sso/delete-provider", "/sso/providers", "/organization/list",
  "/error", "/get-session", "/token", "/ok",
  "/sso/saml2/sp/metadata?providerId=sso_allow", "/sso/saml2/sp/metadata/sso_allow", "/sso/saml2/sp/slo/sso_allow", "/sso/saml2/logout/sso_allow", "/sign-in/email", "/sign-up/email",
];
const cases = [
  ...CLOSED.flatMap(path => ["GET", "HEAD", "POST"].map(method => [method, path])),
  ["POST", "/hexgate/handoff-token"],
  ["GET", "/sso/saml2/sp/acs/sso_allow"],
  ["HEAD", "/sso/saml2/sp/acs/sso_allow"],
];

test.each(cases)("test_when_%s_%s_then_404", async (method, path) => {
  const res = await fetch(`${ISSUER}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: APP },
    body: method === "POST" ? "{}" : undefined,
  });
  expect(res.status).toBe(404);
});

test("test_sign_in_sso_happy_path", async () => {
  expect((await new Browser().postJson(`${ISSUER}/sign-in/sso`, signInBody("sso_allow"))).status).toBe(200);
});

test("test_when_jwks_or_sign_out_then_reached", async () => {
  expect((await fetch(`${ISSUER}/jwks`)).status).toBe(200);
  expect((await new Browser().postJson(`${ISSUER}/sign-out`, {})).status).toBe(200);
});

test.each([
  ["no providerId", { providerId: undefined, email: "a@acme.example" }],
  ["foreign callbackURL", { callbackURL: "https://evil.example/x" }],
  ["protocol-relative callbackURL", { callbackURL: "//evil.example/x" }],
  ["foreign errorCallbackURL", { errorCallbackURL: "https://evil.example/x" }],
  ["foreign newUserCallbackURL", { newUserCallbackURL: "https://evil.example/x" }],
  ["no errorCallbackURL", { errorCallbackURL: undefined }],
])("test_when_sign_in_sso_has_%s_then_404", async (_, overrides) => {
  const body = { ...signInBody("sso_allow"), ...overrides };
  expect((await new Browser().postJson(`${ISSUER}/sign-in/sso`, body)).status).toBe(404);
});

test("test_when_callback_url_is_relative_then_allowed", () => {
  expect(signInAllowed({ ...signInBody("sso_allow"), callbackURL: "/sso/complete" }, APP)).toBe(true);
});

test("test_when_called_server_side_then_hook_lets_it_through", async () => {
  // No request: auth.api.* runs the same hooks and must not be refused.
  await expect(app.auth.api.getJwks()).resolves.toHaveProperty("keys");
});

test("test_when_configured_from_env_then_trusted_origins_is_the_dashboard_only", async () => {
  const config = loadConfig({
    HEXGATE_AUTH_ISSUER: "https://app.hexgate.example/api/auth",
    HEXGATE_AUTH_DATABASE_URL: "postgresql://unused",
    HEXGATE_AUTH_SECRET: "s",
    HEXGATE_AUTH_INTERNAL_TOKEN: "t",
  });
  const pool = new pg.Pool();
  const auth = createAuth({ ...config, pool });
  expect(auth.options.trustedOrigins).toEqual(["https://app.hexgate.example"]);
  expect(config.issuer).toBe("https://app.hexgate.example/api/auth");
  await pool.end();
});

test.each([
  ["trailing_slash", "https://app.hexgate.example/api/auth/"],
  ["path_prefix", "https://app.hexgate.example/auth/api/auth"],
  ["query", "https://app.hexgate.example/api/auth?x=1"],
])("test_when_issuer_has_%s_then_config_refused", (_, issuer) => {
  const env = { HEXGATE_AUTH_DATABASE_URL: "x", HEXGATE_AUTH_SECRET: "s", HEXGATE_AUTH_INTERNAL_TOKEN: "t" };
  expect(() => loadConfig({ ...env, HEXGATE_AUTH_ISSUER: issuer })).toThrow(/HEXGATE_AUTH_ISSUER/);
});

// A proxy forwards everything under /api/auth/; none of it may resolve elsewhere.
test.each(["//x:99999/", "/api/auth/..\\..\\internal/providers/sso_allow", "/api/auth/%2e%2e/%2e%2e/internal/providers/sso_allow", "/api/auth/sso/callback/../../../internal/providers/sso_allow"])(
  "test_when_path_walks_out_of_api_auth_then_404 %s",
  async path => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: 39100, path, headers: { authorization: "Bearer internal-test-token" } }, res => resolve(res.statusCode!));
      req.on("error", reject).end();
    });
    expect(status).toBe(404);
  },
);
