// platform-api discovers the IdP and sends explicit endpoints; Better Auth must
// then fetch nothing to start a sign-in, so an issuer it does not trust never
// receives a discovery request.
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { upsertProvider } from "../src/internal.ts";
import { APP, ISSUER, KEYCLOAK, signInBody, startApp, type App } from "./harness.ts";

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(() => app.close());
afterEach(() => vi.restoreAllMocks());

async function storeProvider(providerId: string, idp: string, withEndpoints: boolean) {
  const { adapter } = await app.auth.$context;
  const endpoints = { authorizationEndpoint: `${idp}/authorize`, tokenEndpoint: `${idp}/token`, jwksEndpoint: `${idp}/jwks` };
  await upsertProvider(adapter, ISSUER, providerId, { issuer: idp, clientId: "c", clientSecret: "s", ...endpoints, domain: "x.example" });
  if (withEndpoints) return;
  const config = { issuer: idp, clientId: "c", clientSecret: "s", pkce: true };
  await adapter.update({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }], update: { oidcConfig: JSON.stringify(config) } });
}

function startSignIn(providerId: string) {
  return app.auth.handler(new Request(`${ISSUER}/sign-in/sso`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: APP },
    body: JSON.stringify(signInBody(providerId)),
  }));
}

const spyOnFetch = () => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }));

test("test_when_endpoints_explicit_then_sign_in_runs_no_discovery", async () => {
  const idp = "https://idp.untrusted-hexgate.example";
  await storeProvider("sso_explicit", idp, true);
  const fetchSpy = spyOnFetch();
  const res = await startSignIn("sso_explicit");
  expect(res.status).toBe(200);
  expect(((await res.json()) as { url: string }).url).toMatch(new RegExp(`^${idp}/authorize\\?`));
  expect(fetchSpy).not.toHaveBeenCalled();
});

// The spy does see Better Auth's discovery when a stored config lacks the
// endpoints and the issuer is trusted, so the test above is not vacuous.
test("test_when_endpoints_missing_then_sign_in_attempts_discovery", async () => {
  const idp = `${KEYCLOAK}/realms/nowhere`;
  await storeProvider("sso_partial", idp, false);
  const fetchSpy = spyOnFetch();
  expect((await startSignIn("sso_partial")).status).not.toBe(200);
  expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`${idp}/.well-known/openid-configuration`);
});
