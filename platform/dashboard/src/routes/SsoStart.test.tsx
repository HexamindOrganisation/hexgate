import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pendingConsentReturn, stashConsentReturn } from "@/lib/oauth_consent";
import { SsoStartPage } from "@/routes/SsoStart";
import { json, stubRoutes } from "@/test/fetch";
import { stubLocation } from "@/test/location";
import { renderWithProviders } from "@/test/render";

const SIGN_IN = "/api/auth/sign-in/sso";
const CHECK = "/v1/auth/sso/discover?provider_id=";
const ME = "/v1/users/me";
const LOGOUT = "/v1/auth/cookie/logout";

/** A connection that may start; signed out unless ``routes`` says otherwise. */
function stubStart(routes: Parameters<typeof stubRoutes>[0]) {
  return stubRoutes({
    [CHECK]: () => json({ provider_id: "sso_abc" }),
    ...routes,
  });
}

function calls(spy: ReturnType<typeof stubRoutes>) {
  return spy.mock.calls.map(([url]) => String(url));
}

function renderPage() {
  renderWithProviders(
    <StrictMode>
      <Routes>
        <Route path="/sso/start/:providerId" element={<SsoStartPage />} />
        <Route path="/sign-in" element={<p>sign-in page</p>} />
      </Routes>
    </StrictMode>,
    { initialRoute: "/sso/start/sso_abc" },
  );
}

describe("SsoStartPage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("test_when_a_consent_is_pending_then_it_is_kept", async () => {
    const location = stubLocation();
    stubStart({ [SIGN_IN]: () => json({ url: "https://idp.test/a" }) });
    stashConsentReturn("/oauth/consent?client_id=x");
    renderPage();
    await waitFor(() => expect(location.href).toBe("https://idp.test/a"));
    expect(pendingConsentReturn()).toBe("/oauth/consent?client_id=x");
  });

  it("test_sso_start_happy_path", async () => {
    const location = stubLocation();
    const spy = stubStart({
      [SIGN_IN]: () => json({ url: "https://idp.test/authorize" }),
    });
    renderPage();
    await waitFor(() =>
      expect(location.href).toBe("https://idp.test/authorize"),
    );
    // Checked and started once each, though mounted twice.
    expect(calls(spy)).toEqual([ME, `${CHECK}sso_abc`, SIGN_IN]);
    expect(JSON.parse(String(spy.mock.calls[2][1]?.body))).toEqual({
      providerId: "sso_abc",
      callbackURL: "https://app.test/sso/complete",
      errorCallbackURL: "https://app.test/sign-in?error=sso_failed",
    });
  });

  it("test_when_the_provider_is_refused_then_shows_the_way_back", async () => {
    stubStart({ [SIGN_IN]: () => json({}, 404) });
    renderPage();
    expect(
      await screen.findByText(/Single sign-on failed/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toBeTruthy();
  });

  it.each([404, 422, 429, 502])(
    "test_when_the_check_answers_%i_then_shows_the_sign_in_page",
    async (status) => {
      const spy = stubStart({ [CHECK]: () => json({}, status) });
      renderPage();
      expect(await screen.findByText("sign-in page")).toBeInTheDocument();
      expect(calls(spy)).not.toContain(SIGN_IN);
    },
  );

  it("test_when_already_signed_in_then_starts_only_on_switch_account", async () => {
    const location = stubLocation();
    let signedIn = true;
    const spy = stubStart({
      [ME]: () => (signedIn ? json({ email: "a@acme.test" }) : json({}, 401)),
      [LOGOUT]: () => {
        signedIn = false;
        return json(null, 204);
      },
      [SIGN_IN]: () => json({ url: "https://idp.test/a" }),
    });
    renderPage();
    expect(
      await screen.findByText("Signed in as a@acme.test"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to the dashboard" }),
    ).toHaveAttribute("href", "/");
    expect(calls(spy)).toEqual([ME]);
    await userEvent.click(
      screen.getByRole("button", { name: "Switch account" }),
    );
    await waitFor(() => expect(location.href).toBe("https://idp.test/a"));
    expect(calls(spy)).toContain(LOGOUT);
  });

  it("test_when_the_session_check_fails_then_does_not_start", async () => {
    const spy = stubStart({ [ME]: () => json({}, 500) });
    renderPage();
    expect(
      await screen.findByText(/Single sign-on failed/),
    ).toBeInTheDocument();
    expect(calls(spy)).toEqual([ME]);
  });

  it("test_when_the_session_check_cannot_reach_the_api_then_does_not_start", async () => {
    const spy = stubStart({
      [ME]: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    renderPage();
    expect(
      await screen.findByText(/Single sign-on failed/),
    ).toBeInTheDocument();
    expect(calls(spy)).toEqual([ME]);
  });
});
