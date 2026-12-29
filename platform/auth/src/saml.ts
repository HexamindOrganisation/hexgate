// SAML sign-ins, where Better Auth's own checks stop short of what the
// hand-off needs: the answer must come back to the browser that asked, be
// signed with SHA-256 or stronger by a pinned certificate, and name the person
// by a permanent id. Better Auth checks the rest (assertion signature,
// audience, recipient, times, the request it answers, replay).
import type { GenericEndpointContext } from "better-auth";
import { expireCookie } from "better-auth/cookies";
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
  /** Where the IdP takes sign-in requests. */
  entryPoint: string;
  /** Every certificate the IdP may sign with, PEM. */
  certificates: string[];
  domain: string;
}

function isCertificate(value: unknown): boolean {
  try {
    return typeof value === "string" && new X509Certificate(value) !== null;
  } catch {
    return false;
  }
}

export function isSamlInput(b: Record<string, unknown>): b is Record<string, unknown> & SamlInput {
  const { certificates } = b;
  return (
    [b.issuer, b.entryPoint, b.domain].every(v => typeof v === "string" && v) &&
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

/**
 * Makes samlify, for this whole process, refuse SHA-1 and try every pinned
 * certificate. On its own it takes any algorithm on a posted response (the SSO
 * plugin's `saml.algorithms` option never sees a posted signature), and
 * checks a signature that names no certificate against the first one only, so
 * a sign-in would fail while the IdP rotates its key. Only pinned certificates
 * are tried, so what is trusted does not change.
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
        return verify(xml, { ...strict, metadata });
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
 * visitor in as them. auth.ts lets the cookie travel cross-site for this.
 */
export async function startedHere(ctx: GenericEndpointContext): Promise<boolean> {
  const cookie = ctx.context.createAuthCookie("relay_state");
  const started = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  const relayState: unknown = ctx.body?.RelayState;
  if (typeof relayState === "string" && relayState && relayState === started) return true;
  expireCookie(ctx, cookie);
  return false;
}

// One sign-in's claims, from the check below to the session created after it
// in the same request.
const claimsByRequest = new WeakMap<Request, SessionClaims>();

/**
 * user.validateUserInfo for a SAML sign-in: reads who the assertion names,
 * once Better Auth has verified it, or refuses. A NameID that is not
 * persistent (an email, a login) can pass to another person, who would then
 * get this one's Hexgate user. The email comes from the `email` attribute
 * alone, and SAML has no standard way to say it is verified, so it never is.
 */
export function readAssertion(profile: Record<string, unknown> | undefined, ctx: GenericEndpointContext): { error: string } | undefined {
  const xml = Buffer.from(ctx.body.SAMLResponse, "base64").toString("utf8");
  const nameId = ["Response", "Assertion", "Subject", "NameID"];
  const { iss, sub, format } = samlify.Extractor.extract(xml, [
    { key: "iss", localPath: ["Response", "Assertion", "Issuer"], attributes: [] },
    { key: "sub", localPath: nameId, attributes: [] },
    { key: "format", localPath: nameId, attributes: ["Format"] },
  ]);
  if (typeof iss !== "string" || typeof sub !== "string" || !sub) return { error: "no_issuer_or_name_id" };
  if (format !== PERSISTENT) return { error: "name_id_not_persistent" };
  const email = profile?.email;
  if (typeof email !== "string" || !email) return { error: "no_email_attribute" };
  claimsByRequest.set(ctx.request!, { idpIss: iss, idpSub: sub, idpEmail: email.toLowerCase(), idpEmailVerified: false });
}

export function samlSessionClaims(ctx: GenericEndpointContext): SessionClaims {
  return claimsByRequest.get(ctx.request!) ?? { idpEmailVerified: false };
}
