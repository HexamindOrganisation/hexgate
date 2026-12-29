/**
 * The sign-in page's message for a Google sign-in the api's callback
 * refused (it redirects here with ``?error=google_signin_failed``).
 */

import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pendingConsentReturn, stashConsentReturn } from "@/lib/oauth_consent";
import { SSO_FAILED } from "@/lib/auth";
import { GOOGLE_SIGNIN_FAILED, SignInPage } from "@/routes/SignIn";
import { json, stubRoutes } from "@/test/fetch";
import { stubLocation } from "@/test/location";
import { renderWithProviders } from "@/test/render";

const MESSAGE = "Google sign-in failed. Try again.";

/** Signed out: every call answers 401 (the Google probe then shows the button). */
function stubSignedOut() {
  return vi.spyOn(window, "fetch").mockImplementation(
    async () =>
      new Response(JSON.stringify({ detail: "x" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

async function renderAt(route: string) {
  const fetchSpy = stubSignedOut();
  renderWithProviders(<SignInPage />, { initialRoute: route });
  await screen.findByRole("button", { name: "Sign in" });
  await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
}

describe("SignInPage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("says Google sign-in failed when the callback sent the user back", async () => {
    await renderAt(`/sign-in?error=${GOOGLE_SIGNIN_FAILED}`);
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
  });

  it.each([
    ["no error", "/sign-in"],
    ["an unknown error code", "/sign-in?error=something_else"],
  ])("shows no Google message with %s", async (_, route) => {
    await renderAt(route);
    expect(screen.queryByText(MESSAGE)).toBeNull();
  });
});

const DISCOVER = "/v1/auth/sso/discover";
const SIGN_IN_SSO = "/api/auth/sign-in/sso";
const LOGIN = "/v1/auth/cookie/login";
const IDP = "https://idp.test/authorize";
const CONSENT = "/oauth/consent?client_id=x";

/** SSO on: the probe is a 422, a known email's domain answers ``found``. */
function discover(found: () => Response) {
  return {
    [`${DISCOVER}?`]: found,
    [DISCOVER]: () => json({ detail: [] }, 422),
  };
}

async function typeEmail(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Email"), "a+b@acme.test");
}

describe("SignInPage single sign-on", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it.each([
    "/sign-in?error=sso_failed",
    `/sign-in?error=${SSO_FAILED}&error_description=Call+555+to+unlock`,
    `/sign-in?error=${SSO_FAILED}&error=invalid_client&error_description=x`,
  ])("test_when_callback_failed_then_one_fixed_message: %s", async (route) => {
    stubSignedOut();
    renderWithProviders(<SignInPage />, { initialRoute: route });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^Single sign-on failed\. Try again, or ask your organization owner\.$/,
    );
  });

  it("test_when_sso_is_off_then_no_button", async () => {
    const spy = stubRoutes({ [DISCOVER]: () => json({}, 404) });
    renderWithProviders(<SignInPage />);
    await waitFor(() => expect(spy).toHaveBeenCalledWith(DISCOVER));
    expect(screen.queryByRole("button", { name: /SSO/ })).toBeNull();
  });

  it("test_continue_with_sso_happy_path", async () => {
    const location = stubLocation();
    const spy = stubRoutes({
      ...discover(() => json({ provider_id: "sso_abc" })),
      [SIGN_IN_SSO]: () => json({ url: IDP }),
    });
    const user = userEvent.setup();
    renderWithProviders(<SignInPage />, {
      initialRoute: { pathname: "/sign-in", state: { from: CONSENT } } as never,
    });
    const button = await screen.findByRole("button", {
      name: "Continue with SSO",
    });
    await typeEmail(user);
    await user.click(button);
    await waitFor(() => expect(location.href).toBe(IDP));
    expect(spy.mock.calls.map(([url]) => url)).toContain(
      `${DISCOVER}?email=a%2Bb%40acme.test`,
    );
    expect(pendingConsentReturn()).toBe(CONSENT);
  });

  it.each([SSO_FAILED, GOOGLE_SIGNIN_FAILED])(
    "test_when_retrying_after_%s_then_keeps_the_consent",
    async (error) => {
      const location = stubLocation();
      stubRoutes({
        ...discover(() => json({ provider_id: "sso_abc" })),
        [LOGIN]: () => json({ detail: "LOGIN_BAD_CREDENTIALS" }, 400),
        [SIGN_IN_SSO]: () => json({ url: IDP }),
      });
      stashConsentReturn(CONSENT);
      const user = userEvent.setup();
      renderWithProviders(<SignInPage />, {
        initialRoute: `/sign-in?error=${error}`,
      });
      const button = await screen.findByRole("button", {
        name: "Continue with SSO",
      });
      await typeEmail(user);
      // A wrong password first: it must not lose the consent either.
      await user.type(screen.getByLabelText("Password"), "pw");
      await user.click(screen.getByRole("button", { name: "Sign in" }));
      await screen.findByText(/Incorrect email or password/);
      expect(pendingConsentReturn()).toBe(CONSENT);
      await user.click(button);
      await waitFor(() => expect(location.href).toBe(IDP));
      expect(pendingConsentReturn()).toBe(CONSENT);
    },
  );

  it("test_when_creating_an_account_after_sso_failed_then_keeps_the_consent", async () => {
    stubSignedOut();
    stashConsentReturn(CONSENT);
    function SignUpProbe() {
      const state = useLocation().state as { from?: string } | null;
      return <p>return to {state?.from}</p>;
    }
    renderWithProviders(
      <Routes>
        <Route path="/sign-in" element={<SignInPage />} />
        <Route path="/sign-up" element={<SignUpProbe />} />
      </Routes>,
      { initialRoute: `/sign-in?error=${SSO_FAILED}` },
    );
    await userEvent.click(
      await screen.findByRole("link", { name: "Create one" }),
    );
    expect(screen.getByText(`return to ${CONSENT}`)).toBeInTheDocument();
  });

  it("test_when_a_fresh_password_sign_in_then_drops_an_old_consent", async () => {
    stubRoutes({ [LOGIN]: () => json({ detail: "x" }, 400) });
    stashConsentReturn(CONSENT);
    const user = userEvent.setup();
    renderWithProviders(<SignInPage />, { initialRoute: "/sign-in" });
    await typeEmail(user);
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/Incorrect email or password/);
    expect(pendingConsentReturn()).toBeNull();
  });

  it("test_when_no_email_then_focuses_the_field", async () => {
    const spy = stubRoutes(discover(() => json({}, 404)));
    const user = userEvent.setup();
    renderWithProviders(<SignInPage />);
    await user.click(
      await screen.findByRole("button", { name: "Continue with SSO" }),
    );
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(screen.getByText("Enter a valid email")).toBeInTheDocument();
    expect(String(spy.mock.calls.at(-1)?.[0])).not.toContain("?email=");
  });

  it.each([
    [404, "Your company has not set up SSO."],
    [429, "Too many attempts. Wait a minute and try again."],
  ])("test_when_discover_answers_%i_then_says_so", async (status, message) => {
    stubRoutes(discover(() => json({}, status)));
    const user = userEvent.setup();
    renderWithProviders(<SignInPage />);
    const button = await screen.findByRole("button", {
      name: "Continue with SSO",
    });
    await typeEmail(user);
    await user.click(button);
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("test_when_password_login_answers_sso_required_then_starts_sso", async () => {
    const location = stubLocation();
    stubRoutes({
      [LOGIN]: () =>
        json({ detail: { code: "sso_required", provider_id: "sso_abc" } }, 400),
      [SIGN_IN_SSO]: () => json({ url: IDP }),
    });
    const user = userEvent.setup();
    renderWithProviders(<SignInPage />);
    await screen.findByRole("button", { name: "Sign in" });
    await typeEmail(user);
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(location.href).toBe(IDP));
    expect(screen.queryByText(/Incorrect email or password/)).toBeNull();
  });
});
