import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";
import { SsoSettings } from "./SsoSettings";

const CONN = {
  protocol: "oidc",
  issuer: "https://idp.example.com",
  client_id: "cid",
  redirect_uri: "https://app.hexgate.ai/api/auth/sso/callback/sso_abc123",
  scopes: ["openid", "email", "profile"],
  enforced: false,
  break_glass_user_id: null as string | null,
  needs_secret: false,
  domains: [
    {
      domain: "acme.com",
      txt_name: "n",
      txt_value: "v",
      verified_at: "2026-12-17T00:00:00Z" as string | null,
    },
  ],
};

const member = (id: string, role: string) => ({
  user_id: id,
  email: `${id}@acme.com`,
  role,
  joined_at: "2026-01-01T00:00:00Z",
});
const MEMBERS = [
  member("ann", "owner"),
  member("bob", "owner"),
  member("cat", "admin"),
];

/** A server holding one connection: PATCH merges into it, or is refused. */
function serve(conn = CONN, refusal?: { status: number; code: string }) {
  let stored = conn;
  const patches: unknown[] = [];
  const json = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status });
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    if (String(input) === "/v1/orgs/o1/members") return json(200, MEMBERS);
    if (init?.method === "PATCH") {
      const body = JSON.parse(init.body as string);
      patches.push(body);
      if (refusal)
        return json(refusal.status, { detail: { code: refusal.code } });
      stored = { ...stored, ...body };
      return json(204, null);
    }
    return json(200, stored);
  });
  return patches;
}

const picker = () =>
  screen.findByLabelText("Owner who can sign in without SSO");
const toggle = () => screen.findByRole("checkbox", { name: /Require SSO/ });
const save = () => screen.findByRole("button", { name: "Save sign-in rules" });

async function choose(user: ReturnType<typeof userEvent.setup>, name: string) {
  await waitFor(async () => expect(await picker()).toBeEnabled());
  await user.click(await picker());
  await user.click(await screen.findByRole("option", { name }));
}

describe("SsoEnforcement", () => {
  afterEach(() => vi.restoreAllMocks());

  it("test_enforce_happy_path", async () => {
    const patches = serve();
    renderWithProviders(<SsoSettings orgId="o1" />);
    const user = userEvent.setup();
    await choose(user, "ann@acme.com");
    await user.click(await toggle());
    await user.click(await save());
    await waitFor(() =>
      expect(patches).toEqual([{ enforced: true, break_glass_user_id: "ann" }]),
    );
    expect(await toggle()).toBeChecked();
    expect(await picker()).toHaveTextContent("ann@acme.com");
    await waitFor(async () => expect(await save()).toHaveFocus());
  });

  it("test_when_picker_opened_then_only_owners_listed", async () => {
    serve();
    renderWithProviders(<SsoSettings orgId="o1" />);
    const user = userEvent.setup();
    await waitFor(async () => expect(await picker()).toBeEnabled());
    await user.click(await picker());
    const names = (await screen.findAllByRole("option")).map(
      (o) => o.textContent,
    );
    expect(names).toEqual(["No one", "ann@acme.com", "bob@acme.com"]);
  });

  it("test_when_enforced_without_owner_then_message_and_no_request", async () => {
    const patches = serve();
    renderWithProviders(<SsoSettings orgId="o1" />);
    const user = userEvent.setup();
    await user.click(await toggle());
    await user.click(await save());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Choose the owner/,
    );
    expect(patches).toEqual([]);
  });

  it("test_when_owner_cleared_then_enforcement_off_too", async () => {
    const patches = serve({
      ...CONN,
      enforced: true,
      break_glass_user_id: "ann",
    });
    renderWithProviders(<SsoSettings orgId="o1" />);
    const user = userEvent.setup();
    await choose(user, "No one");
    expect(await toggle()).not.toBeChecked();
    await user.click(await save());
    await waitFor(() =>
      expect(patches).toEqual([{ enforced: false, break_glass_user_id: null }]),
    );
  });

  it.each([
    ["demoted", "cat"],
    ["deleted", null],
  ])(
    "test_when_chosen_owner_%s_then_warned",
    async (_, break_glass_user_id) => {
      serve({ ...CONN, enforced: true, break_glass_user_id });
      renderWithProviders(<SsoSettings orgId="o1" />);
      expect(await screen.findByText(/is no longer an owner/)).toBeVisible();
    },
  );

  it("test_when_refused_then_message_and_edit_kept", async () => {
    serve(CONN, { status: 422, code: "sso_break_glass_not_owner" });
    renderWithProviders(<SsoSettings orgId="o1" />);
    const user = userEvent.setup();
    await choose(user, "bob@acme.com");
    await user.click(await save());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /no longer an owner/,
    );
    expect(await picker()).toHaveTextContent("bob@acme.com");
  });

  it("test_when_no_verified_domain_then_says_it_applies_to_no_one", async () => {
    serve({ ...CONN, domains: [{ ...CONN.domains[0], verified_at: null }] });
    renderWithProviders(<SsoSettings orgId="o1" />);
    await userEvent.setup().click(await toggle());
    expect(await screen.findByText(/No domain is verified yet/)).toBeVisible();
  });
});
