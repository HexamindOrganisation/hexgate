import { screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pendingConsentReturn, stashConsentReturn } from "@/lib/oauth_consent";
import { SsoStartPage } from "@/routes/SsoStart";
import { json, stubRoutes } from "@/test/fetch";
import { stubLocation } from "@/test/location";
import { renderWithProviders } from "@/test/render";

const SIGN_IN = "/api/auth/sign-in/sso";

function renderPage() {
  renderWithProviders(
    <StrictMode>
      <Routes>
        <Route path="/sso/start/:providerId" element={<SsoStartPage />} />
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
    stubRoutes({ [SIGN_IN]: () => json({ url: "https://idp.test/a" }) });
    stashConsentReturn("/oauth/consent?client_id=x");
    renderPage();
    await waitFor(() => expect(location.href).toBe("https://idp.test/a"));
    expect(pendingConsentReturn()).toBe("/oauth/consent?client_id=x");
  });

  it("test_sso_start_happy_path", async () => {
    const location = stubLocation();
    const spy = stubRoutes({
      [SIGN_IN]: () => json({ url: "https://idp.test/authorize" }),
    });
    renderPage();
    await waitFor(() =>
      expect(location.href).toBe("https://idp.test/authorize"),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({
      providerId: "sso_abc",
      callbackURL: "https://app.test/sso/complete",
      errorCallbackURL: "https://app.test/sign-in?error=sso_failed",
    });
  });

  it("test_when_the_provider_is_refused_then_shows_the_way_back", async () => {
    stubRoutes({ [SIGN_IN]: () => json({}, 404) });
    renderPage();
    expect(
      await screen.findByText(/Single sign-on failed/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toBeTruthy();
  });
});
