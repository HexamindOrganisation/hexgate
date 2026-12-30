// SAML sign-ins, where Better Auth's own checks stop short of what the
// hand-off needs: the answer must reach a browser that started a sign-in, be
// signed with SHA-256 or stronger by a pinned certificate, and name the person
// by a permanent id. Better Auth checks the rest (assertion signature,
// audience, recipient, times, the request it answers, replay).
import type { GenericEndpointContext } from "better-auth";
import { AsyncLocalStorage } from "node:async_hooks";
import { X509Certificate } from "node:crypto";
import samlify from "samlify";
import type { SessionClaims } from "./claims.ts";

const PERSISTENT = samlify.Constants.namespace.format.persistent;
const { RSA_SHA256, RSA_SHA512 } = samlify.Constants.algorithms.signature;

/** Who the IdP must address its assertions to: one name per connection. An identifier only, nothing is served there. */
export const spEntityId = (authIssuer: string, providerId: string) => `${authIssuer}/sso/saml2/sp/metadata/${providerId}`;

export interface SamlInput {
  protocol: "saml";
  /** The IdP's entityID. */
  issuer: string;
  /** Where the IdP takes sign-in requests, https only: the dashboard navigates to it, so a javascript: URL would run there. */
  entryPoint: string;
  /** Every certificate the IdP may sign with, PEM. */
  certificates: string[];
  domain: string;
}

/** Exactly one PEM block. X509Certificate reads the first and ignores the rest, which samlify then fails on at every sign-in. */
const ONE_PEM = /^\s*-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*$/;

function isCertificate(value: unknown): boolean {
  try {
    return typeof value === "string" && ONE_PEM.test(value) && new X509Certificate(value) !== null;
  } catch {
    return false;
  }
}

/** samlify appends the request to this URL as text, so whitespace the parser would drop, or a fragment, breaks every sign-in. */
const isSignInUrl = (value: unknown) =>
  typeof value === "string" && !/[\s#]/.test(value) && URL.canParse(value) && new URL(value).protocol === "https:";

export function isSamlInput(b: Record<string, unknown>): b is Record<string, unknown> & SamlInput {
  const { certificates } = b;
  return (
    [b.issuer, b.domain].every(v => typeof v === "string" && v) && isSignInUrl(b.entryPoint) &&
    Array.isArray(certificates) && certificates.length > 0 && certificates.every(isCertificate)
  );
}

/** Better Auth's samlConfig: the IdP exactly as pinned, never its metadata document. */
export function samlConfig(input: SamlInput, entityID: string) {
  return {
    entryPoint: input.entryPoint,
    idpMetadata: { entityID: input.issuer, cert: input.certificates },
    spMetadata: { entityID },
    wantAssertionsSigned: true,
    identifierFormat: PERSISTENT,
  };
}

/** What one request's signature check vouched for, and the claims read from it. */
interface SamlRequest {
  /** The assertion as the signature check returned it, never the posted body: a second decode of that could read another document. */
  assertion?: string;
  claims?: SessionClaims;
}
const samlRequest = new AsyncLocalStorage<SamlRequest>();

/** Runs one HTTP request with its own SamlRequest. Outside it, a SAML sign-in is refused. */
export const withSamlRequest = <T>(handle: () => T): T => samlRequest.run({}, handle);

/**
 * Makes samlify, for this whole process, refuse SHA-1 and try every pinned
 * certificate. On its own it takes any algorithm on a posted response (the SSO
 * plugin's `saml.algorithms` option never sees a posted signature), and
 * checks a signature that names no certificate against the first one only, so
 * a sign-in would fail while the IdP rotates its key. Only pinned certificates
 * are tried, so what is trusted does not change. Keeps the assertion it
 * verified for readAssertion.
 */
export function hardenSignatureChecks() {
  const lib = samlify.SamlLib;
  const verify = lib.verifySignature.bind(lib);
  lib.verifySignature = (xml, options) => {
    const strict = { ...options, allowedSignatureAlgorithms: [RSA_SHA256, RSA_SHA512] };
    const pinned = [options.metadata?.getX509Certificate("signing") ?? []].flat(2);
    let failure: unknown;
    for (const certificate of pinned) {
      try {
        const metadata = { getX509Certificate: () => certificate } as unknown as typeof options.metadata;
        // Another key throws; an answer it does return is the same for every key.
        const result = verify(xml, { ...strict, metadata });
        const request = samlRequest.getStore();
        if (request) request.assertion = (result[0] && result[1]) || undefined;
        return result;
      } catch (e) {
        failure = e;
      }
    }
    if (failure) throw failure;
    return [false, null];
  };
}

/**
 * Whether this browser started the sign-in the answer belongs to. Better Auth
 * skips this check for SAML, since the IdP's post is cross-site; without it,
 * anyone could make a visitor's browser post their own answer and sign the
 * visitor in as them. auth.ts lets the cookie travel cross-site for this. A
 * refusal keeps the cookie: it may belong to a sign-in still open in this
 * browser, which a stray post must not cancel.
 */
export async function startedHere(ctx: GenericEndpointContext): Promise<boolean> {
  const cookie = ctx.context.createAuthCookie("relay_state");
  const started = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  const relayState: unknown = ctx.body?.RelayState;
  return typeof relayState === "string" && relayState !== "" && relayState === started;
}

/**
 * user.validateUserInfo for a SAML sign-in: reads who the assertion names,
 * once Better Auth has verified it, or refuses. A NameID that is not
 * persistent (an email, a login) can pass to another person, who would then
 * get this one's Hexgate user. The email comes from the `email` attribute
 * alone, the first value if there are several, and SAML has no standard way to
 * say it is verified, so it never is.
 */
export function readAssertion(profile: Record<string, unknown> | undefined): { error: string } | undefined {
  const request = samlRequest.getStore();
  if (!request?.assertion) return { error: "no_verified_assertion" };
  const nameId = ["Assertion", "Subject", "NameID"];
  const { iss, sub, format } = samlify.Extractor.extract(request.assertion, [
    { key: "iss", localPath: ["Assertion", "Issuer"], attributes: [] },
    { key: "sub", localPath: nameId, attributes: [] },
    { key: "format", localPath: nameId, attributes: ["Format"] },
  ]);
  if (typeof iss !== "string" || typeof sub !== "string" || !sub) return { error: "no_issuer_or_name_id" };
  if (format !== PERSISTENT) return { error: "name_id_not_persistent" };
  const [email] = [profile?.email].flat(); // samlify has dropped empty values
  if (typeof email !== "string" || !email) return { error: "no_email_attribute" };
  request.claims = { idpIss: iss, idpSub: sub, idpEmail: email.toLowerCase(), idpEmailVerified: false };
}

export function samlSessionClaims(): SessionClaims {
  return samlRequest.getStore()?.claims ?? { idpEmailVerified: false };
}
