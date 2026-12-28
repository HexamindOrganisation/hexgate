/**
 * Smoke tests for /orgs/:orgId/settings.
 *
 * Two load-bearing assertions:
 *
 *   1. Plain members see the view-only banner + no Save button.
 *   2. Owners see the form enabled + Save button.
 *
 * Last-owner / leave-org flows would require a deeper backend stub
 * (the auth /users/me + the DELETE handler) — covered by the manual
 * walkthrough + Phase 4's backend tests, not duplicated here.
 */

import type { QueryClient } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Link, Route, Routes } from "react-router-dom";

import { OrgSettingsPage } from "@/routes/OrgSettings";
import { makeQueryClient, renderWithProviders } from "@/test/render";

function stubFetch(routes: Record<string, unknown>): void {
  vi.spyOn(window, "fetch").mockImplementation(
    async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = url.split("?")[0];
      if (path in routes) {
        return new Response(JSON.stringify(routes[path]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  );
}

/** Routed test render — OrgSettings reads :orgId from the URL via
 * useParams, so the MemoryRouter needs the route shape mounted. */
function renderSettings(orgId: string, client?: QueryClient) {
  return renderWithProviders(
    <>
      <Link to="/orgs/org-2/settings">switch org</Link>
      <Routes>
        <Route path="/orgs/:orgId/settings" element={<OrgSettingsPage />} />
      </Routes>
    </>,
    { initialRoute: `/orgs/${orgId}/settings`, client },
  );
}

const ME = {
  id: "me",
  email: "me@example.com",
  is_active: true,
  is_superuser: false,
  is_verified: true,
};

function orgRow(role: "owner" | "member") {
  return {
    id: "org-1",
    slug: "acme",
    name: "Acme Inc",
    assistant_mode: "read_write",
    created_at: "2026-01-01T00:00:00Z",
    role,
  };
}

describe("OrgSettingsPage", () => {
  beforeEach(() => {
    // No localStorage state needed — the page reads from useOrgs(),
    // not the active store, to find the org details.
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders view-only mode for plain members (no save button)", async () => {
    stubFetch({
      "/v1/orgs": [
        {
          id: "org-1",
          slug: "acme",
          name: "Acme Inc",
          assistant_mode: "read_write",
          created_at: "2026-01-01T00:00:00Z",
          role: "member",
        },
      ],
      "/v1/users/me": {
        id: "me",
        email: "plain@example.com",
        is_active: true,
        is_superuser: false,
        is_verified: true,
      },
    });

    renderSettings("org-1");

    await waitFor(() => {
      expect(screen.getByText(/View-only/i)).toBeInTheDocument();
    });
    // Save button isn't rendered for plain members.
    expect(screen.queryByText("Save changes")).not.toBeInTheDocument();
    // "Leave organization" is always available — members can leave.
    expect(screen.getByText("Leave organization")).toBeInTheDocument();
  });

  it("renders editable form + Save button for owners", async () => {
    stubFetch({
      "/v1/orgs": [
        {
          id: "org-1",
          slug: "acme",
          name: "Acme Inc",
          assistant_mode: "read_write",
          created_at: "2026-01-01T00:00:00Z",
          role: "owner",
        },
      ],
      "/v1/users/me": {
        id: "me",
        email: "owner@example.com",
        is_active: true,
        is_superuser: false,
        is_verified: true,
      },
    });

    renderSettings("org-1");

    await waitFor(() => {
      expect(screen.getByLabelText("Name")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Name")).not.toBeDisabled();
    expect(screen.getByLabelText("Slug")).not.toBeDisabled();
    expect(screen.getByText("Save changes")).toBeInTheDocument();
    // The view-only banner shouldn't show.
    expect(screen.queryByText(/View-only/i)).not.toBeInTheDocument();
  });

  it("disables the assistant mode select for plain members", async () => {
    stubFetch({ "/v1/orgs": [orgRow("member")], "/v1/users/me": ME });

    renderSettings("org-1");

    const select = await screen.findByLabelText("Policy assistant");
    expect(select).toBeDisabled();
    expect(select).toHaveTextContent("Read and write");
  });

  it("PATCHes only assistant_mode when an owner changes it", async () => {
    stubFetch({ "/v1/orgs": [orgRow("owner")], "/v1/users/me": ME });
    const user = userEvent.setup();

    renderSettings("org-1");

    await user.click(await screen.findByLabelText("Policy assistant"));
    await user.click(await screen.findByRole("option", { name: "Read only" }));
    await user.click(screen.getByText("Save changes"));

    await waitFor(() => {
      const patch = vi
        .mocked(window.fetch)
        .mock.calls.find(([, init]) => init?.method === "PATCH");
      expect(patch?.[0]).toBe("/v1/orgs/org-1");
      expect(JSON.parse(patch?.[1]?.body as string)).toEqual({
        assistant_mode: "read_only",
      });
    });
  });

  it("goes clean after a save that changes only the assistant mode", async () => {
    let row = orgRow("owner");
    vi.spyOn(window, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = input.toString().split("?")[0];
        if (init?.method === "PATCH") {
          row = { ...row, ...JSON.parse(init.body as string) };
          return Response.json(row);
        }
        if (path.endsWith("/sso")) return new Response("", { status: 404 });
        return Response.json(path === "/v1/orgs" ? [row] : ME);
      },
    );
    const user = userEvent.setup();

    renderSettings("org-1");

    await user.click(await screen.findByLabelText("Policy assistant"));
    await user.click(await screen.findByRole("option", { name: "Read only" }));
    await user.click(screen.getByText("Save changes"));

    // The refetched org carries the saved mode; the form re-seeds from it.
    await waitFor(() => {
      expect(screen.getByText("Save changes")).toBeDisabled();
    });
  });

  it("repopulates the assistant mode when switching org", async () => {
    stubFetch({
      "/v1/orgs": [
        orgRow("owner"),
        { ...orgRow("owner"), id: "org-2", assistant_mode: "off" },
      ],
      "/v1/users/me": ME,
    });
    const user = userEvent.setup();

    renderSettings("org-1");
    expect(await screen.findByLabelText("Policy assistant")).toHaveTextContent(
      "Read and write",
    );

    await user.click(screen.getByText("switch org"));

    await waitFor(() => {
      expect(screen.getByLabelText("Policy assistant")).toHaveTextContent(
        "Off",
      );
    });
  });

  it("shows \"not found\" when the org isn't in the user's list", async () => {
    // Empty list — orgsQuery resolves, but no org matches the URL id.
    stubFetch({
      "/v1/orgs": [],
      "/v1/users/me": {
        id: "me",
        email: "wanderer@example.com",
        is_active: true,
        is_superuser: false,
        is_verified: true,
      },
    });

    renderSettings("nonexistent-org");

    await waitFor(() => {
      expect(screen.getByText(/Organization not found/i)).toBeInTheDocument();
    });
  });
  it("test_when_owner_and_sso_on_then_sso_section_shown", async () => {
    stubFetch({
      "/v1/orgs": [orgRow("owner")],
      "/v1/users/me": ME,
      "/v1/orgs/org-1/sso": {
        protocol: "oidc",
        issuer: "https://idp.example.com",
        client_id: "cid",
        redirect_uri: "https://app.hexgate.ai/api/auth/sso/callback/sso_x",
        scopes: ["openid", "email", "profile"],
        enforced: false,
        break_glass_user_id: null,
        needs_secret: false,
        domains: [],
      },
    });
    renderSettings("org-1");
    expect(await screen.findByText("Single sign-on")).toBeInTheDocument();
  });

  it("test_when_not_owner_then_no_sso_request_or_section", async () => {
    stubFetch({ "/v1/orgs": [orgRow("member")], "/v1/users/me": ME });
    renderSettings("org-1");
    await screen.findByText(/View-only/i);
    expect(screen.queryByText("Single sign-on")).not.toBeInTheDocument();
    const urls = vi.mocked(window.fetch).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/sso"))).toBe(false);
  });

  it("test_when_switching_org_then_typed_sso_secret_is_dropped", async () => {
    stubFetch({
      "/v1/orgs": [orgRow("owner"), { ...orgRow("owner"), id: "org-2" }],
      "/v1/users/me": ME,
      "/v1/orgs/org-1/sso": null,
      "/v1/orgs/org-2/sso": null,
    });
    // Both orgs load as "no connection" from the cache: no loading state
    // unmounts the form between them.
    const client = makeQueryClient();
    client.setQueryData(["org-sso", "org-1"], null);
    client.setQueryData(["org-sso", "org-2"], null);
    const user = userEvent.setup();
    renderSettings("org-1", client);
    await user.type(await screen.findByLabelText("Client secret"), "shh");
    await user.click(screen.getByText("switch org"));
    await waitFor(() =>
      expect(screen.getByLabelText("Client secret")).toHaveValue(""),
    );
  });
});
