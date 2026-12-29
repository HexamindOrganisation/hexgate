// What people do in the browser, on the real dashboard and Keycloak's pages.
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { expect } from "vitest";
import { PASSWORD } from "../test/keycloak.ts";
import { APP, KEYCLOAK, type Stack } from "./stack.ts";

const OWNER_PASSWORD = "e2e-Password-1234";
let browser: Browser;
let contexts: BrowserContext[] = [];

export async function openBrowser() {
  browser = await chromium.launch();
}
export const closeBrowser = () => browser?.close();

/** A new person's browser: no cookies, on no page yet. */
export async function newPage(): Promise<Page> {
  const context = await browser.newContext({ baseURL: APP });
  context.setDefaultTimeout(20_000);
  contexts.push(context);
  return context.newPage();
}

/** Ends a scenario: closes the browsers it opened, but not the owners'. */
export async function closePages(keep: Page[]) {
  const kept = keep.map(page => page.context());
  await Promise.all(contexts.filter(c => !kept.includes(c)).map(c => c.close()));
  contexts = kept;
}

// ---- Signing in ----

/** Types the work email on the sign-in page, up to the company IdP's own page. */
export async function continueWithSso(page: Page, email: string) {
  await page.locator("#email").fill(email);
  await page.getByRole("button", { name: "Continue with SSO" }).click();
}

export async function idpLogin(page: Page, username: string) {
  await page.waitForURL(url => url.origin === KEYCLOAK);
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(PASSWORD);
  await page.locator("#kc-login").click();
}

/** The whole sign-in, from the dashboard's sign-in page through `company`'s IdP. */
export async function ssoSignIn(page: Page, username: string, company: string, email = `${username}@${company}.example`) {
  await page.goto("/sign-in");
  await continueWithSso(page, email);
  await page.waitForURL(url => url.pathname.startsWith(`/realms/${company}/`));
  await idpLogin(page, username);
}

export async function signedIn(username: string, company: string): Promise<Page> {
  const page = await newPage();
  await ssoSignIn(page, username, company);
  await onDashboard(page);
  return page;
}

export async function onDashboard(page: Page) {
  await page.waitForURL(url => url.origin === APP && !/^\/(sign-in|sso|api)\b/.test(url.pathname));
}

// ---- What the session may do ----

export async function getJson<T>(page: Page, path: string): Promise<T> {
  const res = await page.request.get(path);
  expect(res.status(), path).toBe(200);
  return (await res.json()) as T;
}

export const me = (page: Page) => getJson<{ id: string; email: string }>(page, "/v1/users/me");

/** Ids of the orgs the session's user belongs to. */
export async function orgIds(page: Page): Promise<string[]> {
  return (await getJson<{ id: string }[]>(page, "/v1/orgs")).map(org => org.id);
}

export async function status(page: Page, method: string, path: string, data?: unknown): Promise<number> {
  return (await page.request.fetch(path, { method, data, headers: { origin: APP }, maxRedirects: 0 })).status();
}

/** POSTs a new user, org or project; returns its id. */
export async function create(page: Page, path: string, data: object): Promise<string> {
  const res = await page.request.post(path, { data });
  expect(res.status(), path).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

export async function expectSignedOut(page: Page) {
  expect(await status(page, "GET", "/v1/users/me")).toBe(401);
}

// ---- Setting a company up ----

export interface Company {
  id: string;
  owner: Page;
}

/** An owner with a password account and an org, and that org's SSO connection
 * set up in the settings page: the form, the TXT record, Verify. */
export async function setUpCompany(stack: Stack, name: string): Promise<Company> {
  const owner = await newPage();
  // Not on the company's own domain, so the owner stays a password user.
  const email = `${name}-owner@founders.example`;
  await create(owner, "/v1/auth/register", { email, password: OWNER_PASSWORD });
  await owner.goto("/sign-in");
  await owner.locator("#email").fill(email);
  await owner.locator("#password").fill(OWNER_PASSWORD);
  await owner.getByRole("button", { name: "Sign in", exact: true }).click();
  await onDashboard(owner);
  const id = await create(owner, "/v1/orgs", { name, slug: name });

  await owner.goto(`/orgs/${id}/settings`);
  await owner.getByLabel("Issuer").fill(`${KEYCLOAK}/realms/${name}`);
  await owner.getByLabel("Client ID").fill("hexgate");
  await owner.getByLabel("Client secret").fill(`${name}-e2e-secret`);
  await owner.locator("#sso-domains").fill(`${name}.example`);
  await owner.getByRole("button", { name: "Create connection" }).click();
  const domain = owner.getByRole("group", { name: `${name}.example` });
  await domain.waitFor();
  const { domains } = await getJson<{ domains: { txt_name: string; txt_value: string }[] }>(owner, `/v1/orgs/${id}/sso`);
  stack.publishTxt(domains[0].txt_name, domains[0].txt_value);
  await domain.getByRole("button", { name: `Verify ${name}.example` }).click();
  await domain.getByText("Verified", { exact: true }).waitFor();
  return { id, owner };
}
