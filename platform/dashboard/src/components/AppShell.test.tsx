/**
 * Tests for the sidebar app-shell.
 *
 * Surfaces worth pinning:
 *   1. The workspace nav renders its links, and collapsing the sidebar
 *      hides the labels (icon-only mode).
 *   2. The collapse toggle works from both the button and Cmd/Ctrl-B.
 *   3. The account chip shows the signed-in user and signs out.
 *   4. The bootstrap effect auto-picks a first org + project, and heals
 *      a stale (removed-org / deleted-project) selection.
 *
 * The dropdown/label plumbing inside OrgProjectSwitcher has its own
 * test — here we only assert the shell's own behaviour.
 */

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/AppShell";
import { useActive } from "@/lib/active";
import { useUi } from "@/lib/ui";
import { renderWithProviders } from "@/test/render";

const USER = { id: "user-1", email: "dev@example.com", is_verified: true };
const ORG_A = {
  id: "org-a",
  slug: "org-a",
  name: "Org Alpha",
  created_at: "2026-01-01T00:00:00Z",
  role: "owner" as const,
};
const ORG_B = {
  id: "org-b",
  slug: "org-b",
  name: "Org Beta",
  created_at: "2026-01-02T00:00:00Z",
  role: "member" as const,
};
const PROJ_A1 = { id: "proj-a1", name: "alpha-one", org_id: "org-a" };
const PROJ_A2 = { id: "proj-a2", name: "alpha-two", org_id: "org-a" };

/** Stub fetch with canned JSON keyed by path; 404 for anything else so
 * a missed route surfaces as an obvious failure rather than a hang. */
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

/** A fully-wired workspace: a signed-in user, two orgs, two projects
 * under org-a. Individual tests seed the active selection they want. */
function stubWorkspace(): void {
  stubFetch({
    "/v1/users/me": USER,
    "/v1/orgs": [ORG_A, ORG_B],
    "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
    "/v1/orgs/org-b/projects": [],
    "/v1/auth/cookie/logout": {},
    "/v1/auth/google/authorize": {},
  });
}

/** Whether `text` shows in the sidebar: in the page and not folded away. A
 * folded sidebar keeps its labels, hidden from screen readers and inert, so
 * they ease out with its width instead of vanishing at once. */
const shows = (text: string) =>
  screen
    .queryAllByText(text)
    .some((el) => !el.closest('[aria-hidden="true"], [inert]'));

describe("AppShell", () => {
  beforeEach(() => {
    useUi.setState({ sidebarCollapsed: false, focus: false });
    act(() => {
      useActive.setState({
        activeOrgId: ORG_A.id,
        activeProjectId: PROJ_A1.id,
      });
    });
    stubWorkspace();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("renders the workspace nav links", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => {
      expect(screen.getByText("Agents")).toBeInTheDocument();
    });
    for (const label of ["Home", "Policies", "Audit", "API keys"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // Graph and Playground left the sidebar — they live inside an agent now
    // (the hub's Overview graph and its Playground tab).
    expect(screen.queryByText("Graph")).not.toBeInTheDocument();
    expect(screen.queryByText("Playground")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute(
      "href",
      "/",
    );
  });

  it("groups the workspace nav under section headings", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());
    for (const heading of ["Build", "Monitor", "Control"]) {
      expect(screen.getByText(heading)).toBeInTheDocument();
    }
  });

  it("expands an inline, lazily-loaded agent list from the Agents row", async () => {
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
      "/v1/orgs/org-b/projects": [],
      [`/v1/projects/${PROJ_A1.id}/agents/manifest`]: [
        { name: "alpha_bot" },
        { name: "beta_bot" },
      ],
    });
    renderWithProviders(<AppShell />);
    const toggle = await screen.findByRole("button", {
      name: /show agent list/i,
    });
    // Not fetched until opened.
    expect(screen.queryByRole("link", { name: "alpha_bot" })).toBeNull();
    await userEvent.click(toggle);
    expect(
      await screen.findByRole("link", { name: "alpha_bot" }),
    ).toHaveAttribute("href", "/agents/alpha_bot");
    expect(screen.getByRole("link", { name: "beta_bot" })).toBeInTheDocument();
  });

  it("caps a long agent list and keeps the agent being viewed", async () => {
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
      "/v1/orgs/org-b/projects": [],
      [`/v1/projects/${PROJ_A1.id}/agents/manifest`]: Array.from(
        { length: 12 },
        (_, i) => ({ name: `bot_${i}` }),
      ),
    });
    renderWithProviders(<AppShell />, { initialRoute: "/agents/bot_10" });
    await userEvent.click(
      await screen.findByRole("button", { name: /show agent list/i }),
    );
    expect(
      await screen.findByRole("link", { name: "bot_7" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "bot_8" })).toBeNull();
    // Past the cap, but it's the page being viewed.
    expect(screen.getByRole("link", { name: "bot_10" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View all 12 →" })).toHaveAttribute(
      "href",
      "/agents",
    );
  });

  it("doesn't crash on a hub URL with a stray percent sign", async () => {
    renderWithProviders(<AppShell />, { initialRoute: "/agents/50%off" });
    expect(await screen.findByRole("link", { name: "Agents" })).toBeVisible();
  });

  it("says the agent list failed rather than that there are none", async () => {
    // stubWorkspace has no manifest route: it 404s.
    renderWithProviders(<AppShell />);
    await userEvent.click(
      await screen.findByRole("button", { name: /show agent list/i }),
    );
    expect(await screen.findByText("Couldn't load agents")).toBeInTheDocument();
    expect(screen.queryByText("No agents yet")).toBeNull();
  });

  it("says there's no project instead of loading forever", async () => {
    act(() => {
      useActive.setState({ activeOrgId: ORG_B.id, activeProjectId: null });
    });
    renderWithProviders(<AppShell />);
    await userEvent.click(
      await screen.findByRole("button", { name: /show agent list/i }),
    );
    expect(await screen.findByText("No project yet")).toBeInTheDocument();
  });

  it("keeps the Agents row active on an agent's hub page", async () => {
    renderWithProviders(<AppShell />, { initialRoute: "/agents/alpha_bot" });
    expect(await screen.findByRole("link", { name: "Agents" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("counts active bans on the Bans link for admins", async () => {
    vi.restoreAllMocks();
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
      [`/v1/projects/${PROJ_A1.id}/bans`]: [{ id: "b1" }, { id: "b2" }],
    });
    renderWithProviders(<AppShell />);
    expect(
      await screen.findByRole("link", { name: "Bans, 2 active bans" }),
    ).toHaveTextContent("2");
  });

  it("keeps the ban count on the folded rail as a dot, in the link's name", async () => {
    vi.restoreAllMocks();
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
      [`/v1/projects/${PROJ_A1.id}/bans`]: [{ id: "b1" }, { id: "b2" }],
    });
    useUi.setState({ sidebarCollapsed: true });
    renderWithProviders(<AppShell />);
    const link = await screen.findByRole("link", {
      name: "Bans, 2 active bans",
    });
    // The tooltip carries the count; the number fades, the dot shows.
    expect(link).toHaveAttribute("title", "Bans, 2 active bans");
    expect(screen.getByText("2")).toHaveClass("opacity-0");
    expect(link.querySelector(".bg-deny.rounded-full")).not.toHaveClass(
      "opacity-0",
    );
  });

  it("says a project has no agents yet in the agent list", async () => {
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
      "/v1/orgs/org-b/projects": [],
      [`/v1/projects/${PROJ_A1.id}/agents/manifest`]: [],
    });
    renderWithProviders(<AppShell />);
    await userEvent.click(
      await screen.findByRole("button", { name: /show agent list/i }),
    );
    expect(await screen.findByText("No agents yet")).toBeInTheDocument();
  });

  it("names a single active ban in the singular", async () => {
    vi.restoreAllMocks();
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-a/projects": [PROJ_A1, PROJ_A2],
      [`/v1/projects/${PROJ_A1.id}/bans`]: [{ id: "b1" }],
    });
    renderWithProviders(<AppShell />);
    expect(
      await screen.findByRole("link", { name: "Bans, 1 active ban" }),
    ).toBeInTheDocument();
  });

  it("never asks a non-admin for bans (admin-only endpoint)", async () => {
    act(() => {
      useActive.setState({ activeOrgId: ORG_B.id, activeProjectId: "proj-b1" });
    });
    vi.restoreAllMocks();
    stubFetch({
      "/v1/users/me": USER,
      "/v1/orgs": [ORG_A, ORG_B],
      "/v1/orgs/org-b/projects": [
        { id: "proj-b1", name: "beta", org_id: "org-b" },
      ],
    });
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("beta")).toBeInTheDocument());
    const calls = vi.mocked(window.fetch).mock.calls.map(([u]) => String(u));
    expect(calls.some((u) => u.includes("/bans"))).toBe(false);
  });

  it("hides section headings when collapsed", async () => {
    useUi.setState({ sidebarCollapsed: true });
    renderWithProviders(<AppShell />);
    await waitFor(() =>
      expect(screen.getByTitle("Agents")).toBeInTheDocument(),
    );
    expect(shows("Build")).toBe(false);
    // Out of the tab order too.
    expect(screen.getByText("Build").closest("[inert]")).not.toBeNull();
  });

  it("keeps org/account admin out of the product sidebar", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());
    // Organizations moved to the settings space; it's no longer a product nav
    // item, and the settings-space affordances aren't rendered here.
    expect(screen.queryByText("Organizations")).not.toBeInTheDocument();
    expect(screen.queryByText("Back to workspace")).not.toBeInTheDocument();
  });

  it("renders the settings-space nav (not product links) on a settings path", async () => {
    renderWithProviders(<AppShell />, { initialRoute: "/orgs" });
    await waitFor(() =>
      expect(screen.getByText("Organizations")).toBeInTheDocument(),
    );
    for (const label of [
      "Members",
      "Organization settings",
      "Account",
      "Back to workspace",
    ]) {
      expect(shows(label)).toBe(true);
    }
    // Product features do not appear in the settings sidebar.
    expect(screen.queryByText("Policies")).not.toBeInTheDocument();
    expect(screen.queryByText("Playground")).not.toBeInTheDocument();
  });

  it("scopes settings links to the URL's org, not the active org", async () => {
    // Active org is A (beforeEach), but the URL is org B — the sidebar's
    // org-scoped links must target B so a deep-link/refresh stays consistent.
    renderWithProviders(<AppShell />, {
      initialRoute: "/orgs/org-b/settings",
    });
    await waitFor(() =>
      expect(screen.getByText("Members")).toBeInTheDocument(),
    );
    expect(screen.getByRole("link", { name: "Members" })).toHaveAttribute(
      "href",
      "/orgs/org-b/members",
    );
    expect(
      screen.getByRole("link", { name: "Organization settings" }),
    ).toHaveAttribute("href", "/orgs/org-b/settings");
  });

  it("hides org-scoped links on the pure account page", async () => {
    renderWithProviders(<AppShell />, { initialRoute: "/settings" });
    await waitFor(() =>
      expect(screen.getByText("Account")).toBeInTheDocument(),
    );
    // Organizations + Account stay; the org-scoped admin links don't apply here.
    expect(screen.getByText("Organizations")).toBeInTheDocument();
    expect(screen.queryByText("Members")).not.toBeInTheDocument();
    expect(screen.queryByText("Organization settings")).not.toBeInTheDocument();
  });

  it("keeps the settings sidebar, without org links, on connected apps", async () => {
    renderWithProviders(<AppShell />, { initialRoute: "/connected-apps" });
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Connected apps" }),
      ).toHaveAttribute("href", "/connected-apps"),
    );
    // Per user, like Account: no org is in play, and no product links.
    expect(screen.queryByText("Members")).not.toBeInTheDocument();
    expect(screen.queryByText("Policies")).not.toBeInTheDocument();
  });

  it("reads a trailing slash like the bare settings path", async () => {
    renderWithProviders(<AppShell />, { initialRoute: "/connected-apps/" });
    await waitFor(() => expect(shows("Back to workspace")).toBe(true));
    expect(screen.queryByText("Members")).not.toBeInTheDocument();
    expect(screen.queryByText("Policies")).not.toBeInTheDocument();
  });

  it("folds the agent list and its toggle with the sidebar, keeping the icon", async () => {
    const user = userEvent.setup();
    renderWithProviders(<AppShell />);
    await user.click(
      await screen.findByRole("button", { name: "Show agent list" }),
    );
    const toggle = screen.getByRole("button", { name: "Hide agent list" });
    const list = await screen.findByText(/No agents yet|Couldn't load agents/);
    expect(list.closest("[inert]")).toBeNull();

    act(() => useUi.setState({ sidebarCollapsed: true }));
    // The list and the chevron leave the tab order; the row keeps its icon,
    // named by its title.
    expect(list.closest("[inert]")).not.toBeNull();
    expect(toggle).toHaveAttribute("inert");
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute(
      "title",
      "Agents",
    );

    act(() => useUi.setState({ sidebarCollapsed: false }));
    expect(list.closest("[inert]")).toBeNull();
    expect(toggle).not.toHaveAttribute("inert");
  });

  it("collapsing the sidebar hides the nav labels", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Collapse sidebar" }));

    expect(useUi.getState().sidebarCollapsed).toBe(true);
    // Labels fade out in icon-only mode, the rows named by their titles; the
    // toggle flips to "Expand".
    expect(shows("Agents")).toBe(false);
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute(
      "title",
      "Agents",
    );
    expect(
      screen.getByRole("button", { name: "Expand sidebar" }),
    ).toBeInTheDocument();
  });

  it("Cmd/Ctrl-B toggles the sidebar", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());

    act(() => {
      fireEvent.keyDown(window, { key: "b", metaKey: true });
    });
    expect(useUi.getState().sidebarCollapsed).toBe(true);

    act(() => {
      fireEvent.keyDown(window, { key: "B", ctrlKey: true });
    });
    expect(useUi.getState().sidebarCollapsed).toBe(false);
  });

  it("ignores Cmd/Ctrl-B while typing in an editable target", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());

    // A press originating in an input (or the CodeMirror editor, which binds
    // Ctrl-B to move-left) must not toggle the sidebar.
    const input = document.createElement("input");
    document.body.appendChild(input);
    const before = useUi.getState().sidebarCollapsed;
    act(() => {
      fireEvent.keyDown(input, { key: "b", metaKey: true });
    });
    expect(useUi.getState().sidebarCollapsed).toBe(before);
    input.remove();
  });

  it("ignores a repeated or over-modified Cmd/Ctrl-B", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());
    const before = useUi.getState().sidebarCollapsed;

    act(() => {
      fireEvent.keyDown(window, { key: "b", metaKey: true, repeat: true });
    });
    act(() => {
      fireEvent.keyDown(window, { key: "b", ctrlKey: true, altKey: true });
    });
    expect(useUi.getState().sidebarCollapsed).toBe(before); // neither toggled
  });

  it("shows icons in Focus mode and keeps the user's own choice", async () => {
    renderWithProviders(<AppShell />);
    await waitFor(() => expect(screen.getByText("Agents")).toBeInTheDocument());

    act(() => useUi.getState().setFocus(true));
    expect(shows("Agents")).toBe(false);
    expect(useUi.getState().sidebarCollapsed).toBe(false);

    // ⌘B ends Focus rather than flip the hidden flag.
    act(() => {
      fireEvent.keyDown(window, { key: "b", metaKey: true });
    });
    expect(useUi.getState().focus).toBe(false);
    expect(useUi.getState().sidebarCollapsed).toBe(false);
    expect(shows("Agents")).toBe(true);
  });

  it("shows the signed-in user and signs out", async () => {
    const user = userEvent.setup();
    renderWithProviders(<AppShell />);

    // Username (email local-part) shows in the account chip.
    await waitFor(() => expect(screen.getByText("dev")).toBeInTheDocument());

    await user.click(screen.getByText("dev"));
    await user.click(await screen.findByText("Log out"));

    await waitFor(() => {
      expect(window.fetch).toHaveBeenCalledWith(
        "/v1/auth/cookie/logout",
        expect.anything(),
      );
    });
  });

  it("bootstraps a first org and project when nothing is active", async () => {
    act(() => {
      useActive.setState({ activeOrgId: null, activeProjectId: null });
    });
    renderWithProviders(<AppShell />);

    await waitFor(() => {
      expect(useActive.getState().activeOrgId).toBe(ORG_A.id);
    });
    await waitFor(() => {
      expect(useActive.getState().activeProjectId).toBe(PROJ_A1.id);
    });
  });

  it("heals a stale active org that the user no longer belongs to", async () => {
    act(() => {
      useActive.setState({ activeOrgId: "ghost-org", activeProjectId: null });
    });
    renderWithProviders(<AppShell />);

    await waitFor(() => {
      expect(useActive.getState().activeOrgId).toBe(ORG_A.id);
    });
  });

  it("heals a stale active project that no longer exists", async () => {
    act(() => {
      useActive.setState({
        activeOrgId: ORG_A.id,
        activeProjectId: "ghost-project",
      });
    });
    renderWithProviders(<AppShell />);

    await waitFor(() => {
      expect(useActive.getState().activeProjectId).toBe(PROJ_A1.id);
    });
  });
});
