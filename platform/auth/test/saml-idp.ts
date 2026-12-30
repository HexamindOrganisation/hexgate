// A SAML IdP the tests control: it answers a sign-in with whatever assertion a
// test asks for, signed with keys made for the run.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import samlify from "samlify";
import { type Browser, ISSUER, KEYCLOAK, startSignIn } from "./harness.ts";

export const SAML_ISSUER = "https://idp.saml.example/entity";
export const PERSISTENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
const { RSA_SHA256 } = samlify.Constants.algorithms.signature;

export interface Key { key: string; cert: string }

export function makeKey(): Key {
  const dir = mkdtempSync(join(tmpdir(), "saml-idp-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=idp", "-days", "2", "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** The internal PUT body for this IdP, as platform-api will send it. */
export function samlProvider(certificates: string[], overrides: Record<string, unknown> = {}) {
  return { protocol: "saml", issuer: SAML_ISSUER, entryPoint: "https://idp.saml.example/sso", certificates, domain: "acme.example", ...overrides };
}

export const acsUrl = (providerId: string) => `${ISSUER}/sso/saml2/sp/acs/${providerId}`;
export const spEntity = (providerId: string) => `${ISSUER}/sso/saml2/sp/metadata/${providerId}`;

export interface Started { requestId: string; relayState: string; request: string }

/** Starts a sign-in and reads the request the browser carries to the IdP. */
export async function startSaml(browser: Browser, providerId: string): Promise<Started> {
  const params = new URL(await startSignIn(browser, providerId)).searchParams;
  const request = samlify.Utility.inflateString(params.get("SAMLRequest")!);
  return { request, requestId: request.match(/\bID="([^"]+)"/)![1], relayState: params.get("RelayState")! };
}

export interface Answer {
  signer: Key;
  inResponseTo?: string;
  issuer?: string;
  nameId?: string;
  format?: string;
  /** null: no email attribute. Several: one attribute with several values. */
  email?: string | string[] | null;
  audience?: string;
  recipient?: string;
  destination?: string;
  /** Minutes from now. */
  expires?: number;
  timestamps?: boolean;
  algorithm?: string;
  /** Leave the certificate out of the signature. */
  anonymous?: boolean;
  sign?: "assertion" | "response" | "both" | "none";
  /** Signs the response when `sign` is "both"; `signer` by default. */
  responseSigner?: Key;
}

function withSignature(xml: string, part: "assertion" | "response", signer: Key, { algorithm, anonymous }: Answer): string {
  const element = part === "response" ? "/*" : "/*/*[local-name(.)='Assertion']";
  const signed = samlify.SamlLib.constructSAMLSignature({
    rawSamlMessage: xml,
    ...(part === "response" ? { isMessageSigned: true } : { referenceTagXPath: element }),
    privateKey: signer.key,
    signingCert: samlify.Utility.normalizeCerString(signer.cert),
    signatureAlgorithm: algorithm ?? RSA_SHA256,
    signatureConfig: { prefix: "ds", location: { reference: `${element}/*[local-name(.)='Issuer']`, action: "after" } },
    isBase64Output: false,
  });
  // KeyInfo is outside what the signature covers, so it can go; in "both", the response's signature is made after that.
  return anonymous ? signed.replace(/<ds:KeyInfo>.*?<\/ds:KeyInfo>/s, "") : signed;
}

/** The base64 SAMLResponse for `providerId`. */
export function samlResponse(providerId: string, a: Answer): string {
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const id = () => `_${crypto.randomUUID()}`;
  const answers = a.inResponseTo ? ` InResponseTo="${a.inResponseTo}"` : "";
  const until = a.timestamps === false ? "" : ` NotOnOrAfter="${at(a.expires ?? 5)}"`;
  const email = a.email === undefined ? "alice@acme.example" : a.email;
  const issuer = `<saml:Issuer>${a.issuer ?? SAML_ISSUER}</saml:Issuer>`;
  const xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id()}" Version="2.0" IssueInstant="${at(0)}" Destination="${a.destination ?? acsUrl(providerId)}"${answers}>` +
    `${issuer}<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    `<saml:Assertion ID="${id()}" Version="2.0" IssueInstant="${at(0)}">${issuer}` +
    `<saml:Subject><saml:NameID Format="${a.format ?? PERSISTENT}">${a.nameId ?? "person-1"}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData Recipient="${a.recipient ?? acsUrl(providerId)}" NotOnOrAfter="${at(a.expires ?? 5)}"${answers}/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions${until}><saml:AudienceRestriction><saml:Audience>${a.audience ?? spEntity(providerId)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    (email === null ? "" : `<saml:AttributeStatement><saml:Attribute Name="email">${[email].flat().map(value => `<saml:AttributeValue>${value}</saml:AttributeValue>`).join("")}</saml:Attribute></saml:AttributeStatement>`) +
    `</saml:Assertion></samlp:Response>`;
  if (a.sign === "none") return Buffer.from(xml).toString("base64");
  let signed = xml;
  // The assertion first: the response's signature then covers it, signature included.
  if (a.sign !== "response") signed = withSignature(signed, "assertion", a.signer, a);
  if (a.sign === "response" || a.sign === "both") signed = withSignature(signed, "response", a.responseSigner ?? a.signer, a);
  return Buffer.from(signed).toString("base64");
}

/** Posts the answer as the IdP's page makes the browser do: a cross-site form. */
export function postAnswer(browser: Browser, providerId: string, fields: Record<string, string>) {
  return browser.fetch(acsUrl(providerId), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded", origin: KEYCLOAK,
      "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
    },
    body: new URLSearchParams(fields),
  });
}
