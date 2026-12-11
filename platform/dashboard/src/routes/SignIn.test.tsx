/**
 * The sign-in page's message for a Google sign-in the api's callback
 * refused (it redirects here with ``?error=google_signin_failed``).
 */

import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_SIGNIN_FAILED, SignInPage } from "@/routes/SignIn";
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
