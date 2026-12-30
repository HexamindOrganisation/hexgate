import { X509Certificate } from "node:crypto";
import samlify from "samlify";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
  APP, acmeProvider, Browser, createIdpClient, createIdpUser, deleteIdpClient, handoffClaims, handoffToken, IDP_ISSUER, internal, ISSUER,
  logInAtIdp, signInBody, startApp, unique, userIdFor,
  type App,
} from "./harness.ts";
import {
  acsUrl, makeKey, PERSISTENT, postAnswer, SAML_ISSUER, samlProvider, samlResponse, spEntity, startSaml, type Answer, type Key,
} from "./saml-idp.ts";

const SSO_FAILED = `${APP}/sign-in?error=sso_failed`;
const COMPLETE = `${APP}/sso/complete`;
const ID = "sso_saml";

let app: App;
let idp: Key;
let next: Key;
let stranger: Key;
beforeAll(async () => {
  [idp, next, stranger] = [makeKey(), makeKey(), makeKey()];
  app = await startApp();
  // Two pinned certificates: the IdP is rotating its key.
  expect((await internal("PUT", ID, samlProvider([idp.cert, next.cert]))).status).toBe(204);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => app.close());

/** Where a browser goes next. Only a real redirect takes it there: with any other status it shows a blank page. */
function landing(res: Response) {
  expect(res.status).toBe(302);
  return res.headers.get("location");
}

/** One sign-in at the test IdP; returns the browser and where it landed. */
async function samlSignIn(answer: Partial<Answer> = {}, providerId = ID, browser = new Browser()) {
  const { requestId, relayState } = await startSaml(browser, providerId);
  const SAMLResponse = samlResponse(providerId, { signer: idp, inResponseTo: requestId, ...answer });
  const res = await postAnswer(browser, providerId, { SAMLResponse, RelayState: relayState });
  return { browser, SAMLResponse, relayState, landed: landing(res) };
}

/** Refused: the one failure URL, no session, and one log line with the reason. */
async function expectRefused(browser: Browser, landed: string | null, logged: { mock: { calls: unknown[][] } }, reason: string) {
  expect(landed).toBe(SSO_FAILED);
  expect((await handoffToken(browser)).status).toBe(401);
  const lines = logged.mock.calls.filter(([prefix]) => prefix === "sso callback failed:").map(([, line]) => line);
  expect(lines).toEqual([expect.stringContaining(reason)]);
}
const silenced = () => vi.spyOn(console, "error").mockImplementation(() => {});

test("test_saml_sign_in_happy_path", async () => {
  const { browser, landed } = await samlSignIn({ nameId: "p-alice", email: "Alice@Acme.Example" });
  expect(landed).toBe(COMPLETE);
  expect(await handoffClaims(browser)).toMatchObject({
    provider_id: ID, idp_iss: SAML_ISSUER, idp_sub: "p-alice", email: "alice@acme.example", email_verified: false,
  });
});

/** The local Keycloak speaks http only, which the PUT refuses: change the stored row instead. */
async function useHttpEntryPoint(providerId: string, entryPoint: string) {
  const { adapter } = await app.auth.$context;
  const where = [{ field: "providerId", value: providerId }];
  const row = await adapter.findOne<{ samlConfig: string }>({ model: "ssoProvider", where });
  const samlConfig = JSON.stringify({ ...JSON.parse(row!.samlConfig), entryPoint });
  await adapter.update({ model: "ssoProvider", where, update: { samlConfig } });
}

// A real IdP's own request parsing, metadata and response, not this suite's idea of them.
test("test_when_idp_is_keycloak_then_signs_in", async () => {
  const providerId = "sso_kcsaml";
  const descriptor = await (await fetch(`${IDP_ISSUER}/protocol/saml/descriptor`)).text();
  const body = descriptor.match(/X509Certificate>([^<]+)</)![1];
  const certificate = new X509Certificate(Buffer.from(body, "base64")).toString();
  expect((await internal("PUT", providerId, samlProvider([certificate], { issuer: IDP_ISSUER }))).status).toBe(204);
  await useHttpEntryPoint(providerId, `${IDP_ISSUER}/protocol/saml`);
  await deleteIdpClient(spEntity(providerId)); // a run that stopped halfway left it
  await createIdpClient({
    clientId: spEntity(providerId), protocol: "saml", redirectUris: [acsUrl(providerId)], frontchannelLogout: true,
    attributes: { "saml.assertion.signature": "true", "saml.server.signature": "true", "saml.client.signature": "false", "saml.signature.algorithm": "RSA_SHA256" },
    protocolMappers: [{
      name: "email", protocol: "saml", protocolMapper: "saml-user-property-mapper",
      config: { "user.attribute": "email", "attribute.name": "email", "attribute.nameformat": "Basic" },
    }],
  });
  try {
    const name = unique("saml");
    await createIdpUser(name, `${name}@acme.example`);
    const subs: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const browser = new Browser();
      const page = await (await logInAtIdp(browser, providerId, name)).text();
      const field = (n: string) => page.match(new RegExp(`name="${n}" value="([^"]*)"`, "i"))![1].replaceAll("&#xa;", "").replaceAll("&#xd;", "");
      const res = await postAnswer(browser, providerId, { SAMLResponse: field("SAMLResponse"), RelayState: field("RelayState") });
      expect(landing(res)).toBe(COMPLETE);
      const claims = await handoffClaims(browser);
      expect(claims).toMatchObject({ idp_iss: IDP_ISSUER, email: `${name}@acme.example`, email_verified: false });
      subs.push(claims.idp_sub);
    }
    expect(subs[0]).toBe(subs[1]);
  } finally {
    await deleteIdpClient(spEntity(providerId));
  }
});

test("test_when_email_has_several_values_then_first_non_empty_one_used", async () => {
  const { browser, landed } = await samlSignIn({ nameId: "p-many", email: ["", "First@Acme.example", "second@acme.example"] });
  expect(landed).toBe(COMPLETE);
  expect(await handoffClaims(browser)).toMatchObject({ idp_sub: "p-many", email: "first@acme.example" });
});

// platform-api refuses a domain the company has not verified, so a later value must not stand in for the first.
test("test_when_first_email_is_on_another_domain_then_handoff_still_carries_it", async () => {
  const { browser } = await samlSignIn({ nameId: "p-other", email: ["first@other.example", "second@acme.example"] });
  expect((await handoffClaims(browser)).email).toBe("first@other.example");
});

test("test_when_idp_renames_user_then_next_handoff_carries_new_email", async () => {
  const { browser: first } = await samlSignIn({ nameId: "p-ren", email: "ren@acme.example" });
  const { browser: second } = await samlSignIn({ nameId: "p-ren", email: "renamed@acme.example" });
  expect(await handoffClaims(second)).toMatchObject({ idp_sub: "p-ren", email: "renamed@acme.example" });
  expect(await handoffClaims(first)).toMatchObject({ idp_sub: "p-ren", email: "ren@acme.example" });
});

test("test_request_asks_for_a_persistent_name_id", async () => {
  const { request } = await startSaml(new Browser(), ID);
  expect(request).toContain(`Format="${PERSISTENT}"`);
  expect(request).toContain(`>${spEntity(ID)}<`);
});

// samlify alone tries only the first pinned certificate when the signature names none.
test.each([
  ["first", false], ["second", false], ["first", true], ["second", true],
])("test_when_signed_by_%s_pinned_certificate_and_unnamed_%s_then_signs_in", async (which, anonymous) => {
  expect((await samlSignIn({ signer: which === "first" ? idp : next, anonymous })).landed).toBe(COMPLETE);
});

// Many IdPs sign both. Each signature may come from either pinned key while the IdP rotates.
test.each<[string, () => Partial<Answer>]>([
  ["the_same_key", () => ({})],
  ["the_second_pinned_key_unnamed", () => ({ signer: next, anonymous: true })],
  ["two_pinned_keys", () => ({ responseSigner: next })],
])("test_when_response_and_assertion_both_signed_by_%s_then_signs_in", async (_, answer) => {
  const { browser, SAMLResponse, landed } = await samlSignIn({ sign: "both", nameId: "p-both", email: "both@acme.example", ...answer() });
  expect(Buffer.from(SAMLResponse, "base64").toString().match(/<ds:Signature /g)).toHaveLength(2);
  expect(landed).toBe(COMPLETE);
  expect(await handoffClaims(browser)).toMatchObject({ idp_sub: "p-both", email: "both@acme.example" });
});

const { RSA_SHA1 } = samlify.Constants.algorithms.signature;
test.each<[string, () => Partial<Answer>, string]>([
  ["unsigned", () => ({ sign: "none" }), "Invalid SAML response"],
  ["signed_only_as_a_whole", () => ({ sign: "response" }), "assertion signature is required"],
  ["signed_by_an_unpinned_certificate", () => ({ signer: stranger }), "Invalid SAML response"],
  ["signed_by_an_unpinned_unnamed_key", () => ({ signer: stranger, anonymous: true }), "Invalid SAML response"],
  ["signed_with_sha1", () => ({ algorithm: RSA_SHA1 }), "Invalid SAML response"],
  ["from_another_issuer", () => ({ issuer: "https://other.example" }), "Invalid SAML response"],
  ["for_another_audience", () => ({ audience: spEntity("sso_other") }), "Invalid SAML response"],
  ["for_another_recipient", () => ({ recipient: acsUrl("sso_other") }), "Invalid SAML response"],
  ["for_another_destination", () => ({ destination: acsUrl("sso_other") }), "Invalid SAML response"],
  ["expired", () => ({ expires: -10 }), "Invalid SAML response"],
  ["without_timestamps", () => ({ timestamps: false }), "timestamp"],
  ["to_no_request", () => ({ inResponseTo: undefined }), "unsolicited_response"],
  ["to_an_unknown_request", () => ({ inResponseTo: "_unknown" }), "Unknown or expired request ID"],
  ["with_an_email_name_id", () => ({ format: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" }), "name_id_not_persistent"],
  ["with_only_empty_emails", () => ({ email: ["", ""] }), "no_email_attribute"],
  ["with_no_email", () => ({ email: null }), "no_email_attribute"],
])("test_when_response_%s_then_refused", async (_, answer, reason) => {
  const logged = silenced();
  const { browser, landed } = await samlSignIn(answer());
  await expectRefused(browser, landed, logged, reason);
});

test("test_when_assertion_changed_after_signing_then_refused", async () => {
  const logged = silenced();
  const browser = new Browser();
  const { requestId, relayState } = await startSaml(browser, ID);
  const signed = Buffer.from(samlResponse(ID, { signer: idp, inResponseTo: requestId }), "base64").toString();
  const SAMLResponse = Buffer.from(signed.replace("alice@", "owner@")).toString("base64");
  const res = await postAnswer(browser, ID, { SAMLResponse, RelayState: relayState });
  await expectRefused(browser, landing(res), logged, "Invalid SAML response");
});

// Better Auth strips U+202F before it verifies; some Node versions (26, not 22)
// decode it as "/", so there the posted body holds another document. The
// hand-off must name the person in the one that was verified.
test("test_when_body_decodes_two_ways_then_claims_are_the_verified_ones", async () => {
  const browser = new Browser();
  const { requestId, relayState } = await startSaml(browser, ID);
  const answer = samlResponse(ID, { signer: idp, inResponseTo: requestId, nameId: "p-signed", email: "signed@acme.example" });
  const SAMLResponse = `${answer.slice(0, 400)}\u202f${answer.slice(400)}`;
  const res = await postAnswer(browser, ID, { SAMLResponse, RelayState: relayState });
  expect(landing(res)).toBe(COMPLETE);
  expect(await handoffClaims(browser)).toMatchObject({ idp_iss: SAML_ISSUER, idp_sub: "p-signed", email: "signed@acme.example" });
});

// A forged assertion beside the signed one, or around it.
test.each<[string, (signed: string, forged: string) => string]>([
  ["before_the_signed_one", (signed, forged) => signed.replace("<saml:Assertion", `${forged}<saml:Assertion`)],
  ["after_the_signed_one", (signed, forged) => signed.replace("</samlp:Response>", `${forged}</samlp:Response>`)],
  ["around_the_signed_one", (signed, forged) =>
    signed.replace(/<saml:Assertion.*<\/saml:Assertion>/s, genuine => forged.replace("</saml:Assertion>", `<saml:Advice>${genuine}</saml:Advice></saml:Assertion>`))],
])("test_when_forged_assertion_%s_then_refused", async (_, wrap) => {
  const logged = silenced();
  const browser = new Browser();
  const { requestId, relayState } = await startSaml(browser, ID);
  const xml = (answer: Answer) => Buffer.from(samlResponse(ID, answer), "base64").toString();
  const signed = xml({ signer: idp, inResponseTo: requestId });
  const forged = xml({ signer: idp, inResponseTo: requestId, nameId: "p-forged", sign: "none" }).match(/<saml:Assertion.*<\/saml:Assertion>/s)![0];
  const wrapped = wrap(signed, forged);
  expect(wrapped.match(/<saml:Assertion /g)).toHaveLength(2);
  const res = await postAnswer(browser, ID, { SAMLResponse: Buffer.from(wrapped).toString("base64"), RelayState: relayState });
  await expectRefused(browser, landing(res), logged, "contains 2 assertions");
});

// ---- The answer belongs to the browser that asked ----

test.each<[string, (relayState: string) => Record<string, string>]>([
  ["missing", () => ({})],
  ["mismatched", relayState => ({ RelayState: `${relayState}x` })],
])("test_when_relay_state_%s_then_refused_and_open_sign_in_still_finishes", async (_, sent) => {
  const logged = silenced();
  const browser = new Browser();
  const { requestId, relayState } = await startSaml(browser, ID);
  const SAMLResponse = samlResponse(ID, { signer: idp, inResponseTo: requestId });
  const res = await postAnswer(browser, ID, { SAMLResponse, ...sent(relayState) });
  await expectRefused(browser, landing(res), logged, "relay_state_mismatch");
  // The refused post did not cancel the sign-in this browser has open.
  const late = await postAnswer(browser, ID, { SAMLResponse, RelayState: relayState });
  expect(landing(late)).toBe(COMPLETE);
});

test("test_when_attacker_answer_posted_in_victim_browser_then_victim_session_untouched", async () => {
  silenced();
  const { browser: victim } = await samlSignIn({ nameId: "p-victim", email: "victim@acme.example" });
  const attacker = await startSaml(new Browser(), ID);
  const SAMLResponse = samlResponse(ID, { signer: idp, inResponseTo: attacker.requestId, nameId: "p-attacker", email: "attacker@acme.example" });
  for (const withOwnSignInOpen of [false, true]) {
    if (withOwnSignInOpen) await startSaml(victim, ID);
    const res = await postAnswer(victim, ID, { SAMLResponse, RelayState: attacker.relayState });
    expect(landing(res)).toBe(SSO_FAILED);
    expect(await handoffClaims(victim)).toMatchObject({ idp_sub: "p-victim", email: "victim@acme.example" });
  }
});

test("test_when_answer_posted_twice_then_second_refused", async () => {
  silenced();
  const { browser, SAMLResponse, relayState, landed } = await samlSignIn();
  expect(landed).toBe(COMPLETE);
  const again = await postAnswer(browser, ID, { SAMLResponse, RelayState: relayState });
  expect(landing(again)).toBe(SSO_FAILED);
});

// Past the cookie: a stolen answer in a sign-in the thief really started.
test("test_when_used_answer_posted_in_a_new_sign_in_then_refused", async () => {
  const { SAMLResponse } = await samlSignIn();
  const logged = silenced();
  const thief = new Browser();
  const { relayState } = await startSaml(thief, ID);
  const res = await postAnswer(thief, ID, { SAMLResponse, RelayState: relayState });
  await expectRefused(thief, landing(res), logged, "Unknown or expired request ID");
});

test("test_relay_state_cookie_attributes", async () => {
  const res = await new Browser().postJson(`${ISSUER}/sign-in/sso`, signInBody(ID));
  const cookie = res.headers.getSetCookie().find(c => c.includes("relay_state="))!;
  expect(cookie).toMatch(/; HttpOnly/);
  expect(cookie).toMatch(/; Secure/);
  expect(cookie).toMatch(/; SameSite=None/i);
  expect(cookie).toMatch(/; Max-Age=600;/);
});

// The clock moves for the service too: it runs in this process.
test.each<[string, number, string]>([["9_minutes", 9, COMPLETE], ["11_minutes", 11, SSO_FAILED]])(
  "test_when_person_spends_%s_at_the_idp_then_lands_as_expected", async (_, minutes, landed) => {
    silenced();
    const browser = new Browser();
    const { requestId, relayState } = await startSaml(browser, ID);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + minutes * 60_000 });
    try {
      const SAMLResponse = samlResponse(ID, { signer: idp, inResponseTo: requestId });
      expect(landing(await postAnswer(browser, ID, { SAMLResponse, RelayState: relayState }))).toBe(landed);
    } finally {
      vi.useRealTimers();
    }
  });

test("test_when_provider_deleted_during_sign_in_then_refused", async () => {
  await internal("PUT", "sso_gone", samlProvider([idp.cert]));
  const logged = silenced();
  const browser = new Browser();
  const { requestId, relayState } = await startSaml(browser, "sso_gone");
  await internal("DELETE", "sso_gone");
  const res = await postAnswer(browser, "sso_gone", { SAMLResponse: samlResponse("sso_gone", { signer: idp, inResponseTo: requestId }), RelayState: relayState });
  await expectRefused(browser, landing(res), logged, "No SAML provider found");
});

test("test_when_post_has_no_answer_then_refused", async () => {
  const logged = silenced();
  const browser = new Browser();
  const { relayState } = await startSaml(browser, ID);
  await expectRefused(browser, landing(await postAnswer(browser, ID, { RelayState: relayState })), logged, "SAMLResponse");
});

test("test_when_provider_is_oidc_then_saml_answer_refused", async () => {
  silenced();
  await internal("PUT", "sso_oidc", acmeProvider());
  const browser = new Browser();
  const { relayState, requestId } = await startSaml(browser, ID);
  const res = await postAnswer(browser, "sso_oidc", { SAMLResponse: samlResponse("sso_oidc", { signer: idp, inResponseTo: requestId }), RelayState: relayState });
  expect(landing(res)).toBe(SSO_FAILED);
});

// ---- Internal PUT ----

// Each reads as a certificate, and would fail every sign-in if stored.
test.each<[string, () => string]>([
  ["a_bundle_of_two", () => idp.cert + next.cert],
  ["text_before_the_pem", () => `subject=CN = idp\n${idp.cert}`],
  ["text_after_the_pem", () => `${idp.cert}expires soon\n`],
])("test_when_certificate_entry_is_%s_then_400", async (_, entry) => {
  expect((await internal("PUT", "sso_badpem", samlProvider([idp.cert, entry()]))).status).toBe(400);
});

test("test_when_certificate_has_crlf_and_blank_lines_then_signs_in", async () => {
  const cert = `\r\n${idp.cert.replaceAll("\n", "\r\n")}\r\n`;
  expect((await internal("PUT", "sso_crlf", samlProvider([cert]))).status).toBe(204);
  expect((await samlSignIn({}, "sso_crlf")).landed).toBe(COMPLETE);
});

test.each<[string, Record<string, unknown>]>([
  ["no_certificates", { certificates: [] }],
  ["a_certificate_that_is_not_one", { certificates: ["nope"] }],
  ["certificates_as_a_string", { certificates: "nope" }],
  ["no_entry_point", { entryPoint: undefined }],
  ["a_javascript_entry_point", { entryPoint: "javascript:alert(1)//https://idp.saml.example/sso" }],
  ["an_http_entry_point", { entryPoint: "http://idp.saml.example/sso" }],
  ["an_entry_point_with_a_trailing_space", { entryPoint: "https://idp.saml.example/sso " }],
  ["an_entry_point_with_a_fragment", { entryPoint: "https://idp.saml.example/sso#login" }],
  ["an_entry_point_that_is_no_url", { entryPoint: "idp.saml.example/sso" }],
  ["no_issuer", { issuer: "" }],
  ["an_unknown_protocol", { protocol: "ldap" }],
])("test_when_saml_put_has_%s_then_400", async (_, overrides) => {
  const res = await internal("PUT", "sso_badsaml", samlProvider([idp.cert], overrides));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ code: "invalid_provider" });
  expect((await internal("GET", "sso_badsaml")).status).toBe(404);
});

test("test_when_only_certificates_change_then_users_stay_and_old_certificate_refused", async () => {
  silenced();
  await internal("PUT", "sso_rotate", samlProvider([idp.cert]));
  const { browser } = await samlSignIn({ nameId: "p-rot" }, "sso_rotate");
  const before = await userIdFor(app, "sso_rotate", "p-rot");
  await internal("PUT", "sso_rotate", samlProvider([next.cert]));
  expect((await handoffToken(browser)).status).toBe(200);
  expect((await samlSignIn({ nameId: "p-rot" }, "sso_rotate")).landed).toBe(SSO_FAILED);
  expect((await samlSignIn({ nameId: "p-rot", signer: next }, "sso_rotate")).landed).toBe(COMPLETE);
  expect(await userIdFor(app, "sso_rotate", "p-rot")).toBe(before);
});

test.each<[string, () => Record<string, unknown>]>([
  ["issuer", () => samlProvider([idp.cert], { issuer: "https://moved.example" })],
  ["protocol", () => acmeProvider({ issuer: SAML_ISSUER })],
])("test_when_saml_%s_changes_then_users_go", async (_, changed) => {
  const providerId = unique("sso_change");
  await internal("PUT", providerId, samlProvider([idp.cert]));
  const { browser } = await samlSignIn({}, providerId);
  expect((await internal("PUT", providerId, changed())).status).toBe(204);
  expect((await handoffToken(browser)).status).toBe(401);
  expect(await userIdFor(app, providerId, "person-1")).toBeUndefined();
});

test("test_when_oidc_becomes_saml_and_back_then_secret_required", async () => {
  await internal("PUT", "sso_back", acmeProvider());
  expect((await internal("PUT", "sso_back", samlProvider([idp.cert]))).status).toBe(204);
  expect((await samlSignIn({}, "sso_back")).landed).toBe(COMPLETE);
  const res = await internal("PUT", "sso_back", acmeProvider({ clientSecret: undefined }));
  expect(await res.json()).toEqual({ code: "secret_required" });
});
