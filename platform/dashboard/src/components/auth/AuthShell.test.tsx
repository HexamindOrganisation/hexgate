/**
 * AuthShell — the shared pre-login layout. Renders the mark, title and
 * description, wraps children in a card by default, and shows the footer.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { Lock } from "lucide-react";
import { render, screen, waitFor } from "@testing-library/react";

import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import userEvent from "@testing-library/user-event";

import { AuthLink, AuthShell, GoogleContinue } from "./AuthShell";

describe("AuthShell", () => {
  it("renders the title, description and footer", () => {
    render(
      <AuthShell
        title="Sign in"
        description="Welcome back"
        footer={<a href="#">Help</a>}
      >
        <button>Go</button>
      </AuthShell>,
    );
    expect(
      screen.getByRole("heading", { name: "Sign in" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Welcome back")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Help" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go" })).toBeInTheDocument();
  });

  it("wraps children in a card by default, and not when card={false}", () => {
    const { rerender } = render(
      <AuthShell title="t">
        <span data-testid="child">x</span>
      </AuthShell>,
    );
    const carded = screen.getByTestId("child").closest(".bg-card");
    expect(carded).not.toBeNull();

    rerender(
      <AuthShell title="t" card={false}>
        <span data-testid="child">x</span>
      </AuthShell>,
    );
    expect(screen.getByTestId("child").closest(".bg-card")).toBeNull();
  });

  it("spins the mark glyph in a working state", () => {
    const { container } = render(<AuthShell tone="muted" title="Loading…" />);
    expect(container.querySelector(".animate-spin")).not.toBeNull();
  });

  it("shows the full-colour app icon as the brand mark", () => {
    const { container } = render(<AuthShell title="Sign in" />);
    expect(container.querySelector('[stroke="#3b82f6"]')).not.toBeNull();
  });

  it("puts a page's own glyph on the neutral tile, not the app icon's", () => {
    const { container } = render(<AuthShell icon={Lock} title="Reset" />);
    expect(container.querySelector('[stroke="#3b82f6"]')).toBeNull();
    expect(container.querySelector(".bg-action")).not.toBeNull();
  });

  it("carries where the user was headed across a sign-in ↔ sign-up link", async () => {
    // e.g. an invite sends a signed-out user to /sign-in with `from`.
    function Where() {
      const { state } = useLocation();
      return <p>from={(state as { from?: string } | null)?.from}</p>;
    }
    render(
      <MemoryRouter
        initialEntries={[
          { pathname: "/sign-in", state: { from: "/invite/x" } },
        ]}
      >
        <Routes>
          <Route
            path="/sign-in"
            element={<AuthLink to="/sign-up">Create one</AuthLink>}
          />
          <Route path="/sign-up" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole("link", { name: "Create one" }));
    expect(screen.getByText("from=/invite/x")).toBeInTheDocument();
  });
});

describe("GoogleContinue", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Answers every /v1/auth/google/authorize call with the next status. */
  function stubAuthorize(...statuses: number[]) {
    return vi.spyOn(window, "fetch").mockImplementation(async () => {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return new Response(JSON.stringify({ detail: "x" }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    });
  }

  it.each([
    [404, "the route is not mounted"],
    // The SPA catch-all takes only GET: a HEAD probe got 405 here and
    // showed the button with Google sign-in off (#559).
    [405, "the catch-all refuses the method"],
  ])("hides the button on %i (%s)", async (status) => {
    const fetchSpy = stubAuthorize(status);
    render(<GoogleContinue />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: "Continue with Google" }),
    ).toBeNull();
  });

  it("probes with a GET, not a HEAD", async () => {
    const fetchSpy = stubAuthorize(404);
    render(<GoogleContinue />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const init = fetchSpy.mock.calls[0][1];
    expect(init?.method ?? "GET").toBe("GET");
  });

  it("shows an error when starting sign-in fails", async () => {
    stubAuthorize(200, 500);
    render(<GoogleContinue />);
    const button = await screen.findByRole("button", {
      name: "Continue with Google",
    });
    await userEvent.click(button);
    expect(
      await screen.findByText("Google sign-in failed. Try again."),
    ).toBeInTheDocument();
    expect(button).toBeEnabled();
  });

  it("says Google sign-in is off when the route has gone", async () => {
    stubAuthorize(200, 404);
    render(<GoogleContinue />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Continue with Google" }),
    );
    expect(
      await screen.findByText("Google sign-in is not enabled on this server"),
    ).toBeInTheDocument();
  });
});
