import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { USER_QUERY_KEY } from "@/lib/auth";
import { stashConsentReturn } from "@/lib/oauth_consent";
import { SsoCompletePage } from "@/routes/SsoComplete";
import { json, stubRoutes } from "@/test/fetch";
import { makeQueryClient, renderWithProviders } from "@/test/render";

const HANDOFF = "/api/auth/hexgate/handoff-token";
const EXCHANGE = "/v1/auth/sso/exchange";
const SIGN_OUT = "/api/auth/sign-out";

/** What the sign-in page is handed to return to. */
function SignInProbe() {
  const state = useLocation().state as { from?: string } | null;
  return <p>return to {state?.from}</p>;
}

function renderPage(client = makeQueryClient()) {
  renderWithProviders(
    <StrictMode>
      <Routes>
        <Route path="/sso/complete" element={<SsoCompletePage />} />
        <Route path="/" element={<p>home</p>} />
        <Route path="/sign-in" element={<SignInProbe />} />
      </Routes>
    </StrictMode>,
    { initialRoute: "/sso/complete", client },
  );
  return client;
}

function paths(spy: ReturnType<typeof stubRoutes>) {
  return spy.mock.calls.map(([url]) => String(url));
}

describe("SsoCompletePage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it("test_when_it_fails_then_back_to_sign_in_keeps_the_consent", async () => {
    stubRoutes({});
    stashConsentReturn("/oauth/consent?client_id=x");
    renderPage();
    await userEvent.click(
      await screen.findByRole("link", { name: "Back to sign in" }),
    );
    expect(
      screen.getByText("return to /oauth/consent?client_id=x"),
    ).toBeInTheDocument();
  });

  it("test_sso_complete_happy_path", async () => {
    const spy = stubRoutes({
      [HANDOFF]: () => json({ token: "t0k" }),
      [EXCHANGE]: () => json(null, 204),
      [SIGN_OUT]: () => json({ success: true }),
    });
    const client = makeQueryClient();
    client.setQueryData(USER_QUERY_KEY, null);
    renderPage(client);
    expect(await screen.findByText("home")).toBeInTheDocument();
    // Once each, even mounted twice, and the token only in a POST body.
    expect(paths(spy)).toEqual([HANDOFF, EXCHANGE, SIGN_OUT]);
    expect(spy.mock.calls[1][1]?.body).toBe(JSON.stringify({ token: "t0k" }));
    // The cached "signed out" is gone.
    expect(client.getQueryData(USER_QUERY_KEY)).toBeUndefined();
  });

  it.each([
    ["sso_invalid_token", 400, /expired or was already used/],
    ["sso_domain_not_allowed", 400, /domain is not allowed/],
    ["sso_user_inactive", 400, /account is deactivated/],
    ["sso_link_needs_verified_email", 400, /did not mark it as verified/],
    ["sso_auth_unavailable", 503, /unreachable right now/],
  ])(
    "test_when_exchange_answers_%s_then_says_why_and_signs_out",
    async (code, status, message) => {
      const spy = stubRoutes({
        [HANDOFF]: () => json({ token: "t" }),
        [EXCHANGE]: () => json({ detail: { code } }, status),
        [SIGN_OUT]: () => json({}),
      });
      renderPage();
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: "Back to sign in" }),
      ).toBeTruthy();
      await waitFor(() => expect(paths(spy)).toContain(SIGN_OUT));
    },
  );

  it("test_when_no_auth_session_then_nothing_is_exchanged", async () => {
    const spy = stubRoutes({ [SIGN_OUT]: () => json({}) });
    renderPage();
    expect(
      await screen.findByText(/Single sign-on failed/),
    ).toBeInTheDocument();
    expect(paths(spy)).toEqual([HANDOFF, SIGN_OUT]);
  });
});
