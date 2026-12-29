import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";
import { ForgotPasswordPage } from "./ForgotPassword";

function Path() {
  return <p>at {useLocation().pathname}</p>;
}

async function submit(status: number, body: unknown) {
  vi.spyOn(window, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status }),
  );
  renderWithProviders(
    <Routes>
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="*" element={<Path />} />
    </Routes>,
    { initialRoute: "/forgot-password" },
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), "ann@acme.com");
  await user.click(screen.getByRole("button", { name: "Send reset link" }));
}

describe("ForgotPasswordPage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("test_forgot_password_happy_path", async () => {
    await submit(202, null);
    expect(await screen.findByText("Check your email")).toBeVisible();
  });

  it("test_when_sso_required_then_starts_sso", async () => {
    await submit(400, {
      detail: { code: "sso_required", provider_id: "sso_abc123" },
    });
    expect(await screen.findByText("at /sso/start/sso_abc123")).toBeVisible();
  });
});
