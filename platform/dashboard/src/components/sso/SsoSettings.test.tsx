import type { QueryClient } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Toaster } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SsoSettings } from "./SsoSettings";
import { makeQueryClient, renderWithProviders } from "@/test/render";

const CONN = {
  protocol: "oidc",
  issuer: "https://idp.example.com",
  client_id: "cid",
  redirect_uri: "https://app.hexgate.ai/api/auth/sso/callback/sso_abc123",
  scopes: ["openid", "email", "profile"],
  enforced: false,
  break_glass_user_id: null,
  needs_secret: false,
  domains: [
    {
      domain: "acme.com",
      txt_name: "_hexgate-verification.acme.com",
      txt_value: "hexgate-verification=tok",
      verified_at: null,
    },
    {
      domain: "sso_abc123.sso.invalid",
      txt_name: "x",
      txt_value: "y",
      verified_at: null,
    },
  ],
};

type Reply = { status: number; body?: unknown };

const NOT_CONFIGURED: Reply = {
  status: 404,
  body: { detail: { code: "sso_not_configured" } },
};
const UNAVAILABLE: Reply = {
  status: 503,
  body: { detail: { code: "sso_auth_unavailable" } },
};

/** Stub fetch by "METHOD path"; records the calls. ``later`` replaces one
 * key's reply from its second call on. */
function stub(replies: Record<string, Reply>, later?: [string, Reply]) {
  const calls: { key: string; body: string | undefined }[] = [];
  vi.spyOn(window, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${String(input)}`;
      calls.push({ key, body: init?.body as string | undefined });
      const repeat = calls.filter((c) => c.key === key).length > 1;
      const r = (repeat && later?.[0] === key ? later[1] : replies[key]) ?? {
        status: 404,
        body: "Not Found",
      };
      return new Response(
        r.status === 204 ? null : JSON.stringify(r.body ?? null),
        { status: r.status, headers: { "Content-Type": "application/json" } },
      );
    },
  );
  return calls;
}

const GET = "GET /v1/orgs/o1/sso";
const render = (client?: QueryClient) =>
  renderWithProviders(
    <>
      <Toaster />
      <SsoSettings orgId="o1" />
    </>,
    { client },
  );

describe("SsoSettings", () => {
  afterEach(() => vi.restoreAllMocks());

  it("test_when_sso_off_then_section_hidden", async () => {
    const calls = stub({});
    render();
    await waitFor(() => expect(calls.length).toBe(1));
    expect(screen.queryByText("Single sign-on")).not.toBeInTheDocument();
  });

  it("test_when_not_configured_then_form_and_static_info_only", async () => {
    stub({
      [GET]: { status: 404, body: { detail: { code: "sso_not_configured" } } },
    });
    render();
    expect(await screen.findByLabelText("Issuer")).toBeInTheDocument();
    expect(screen.getByText("openid email profile")).toBeInTheDocument();
    expect(screen.queryByText("Redirect URI")).not.toBeInTheDocument();
    expect(screen.getByText(/appear here once you save/)).toBeInTheDocument();
  });

  it("test_when_connected_then_uris_domains_and_no_placeholder", async () => {
    stub({ [GET]: { status: 200, body: CONN } });
    render();
    expect(await screen.findByText(CONN.redirect_uri)).toBeInTheDocument();
    expect(
      screen.getByText(`${window.location.origin}/sso/start/sso_abc123`),
    ).toBeInTheDocument();
    expect(screen.getAllByText("acme.com").length).toBeGreaterThan(0);
    expect(screen.getByText("hexgate-verification=tok")).toBeInTheDocument();
    expect(screen.queryByText(/sso\.invalid/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Domains")).toHaveValue("acme.com");
  });

  it("test_when_needs_secret_then_banner", async () => {
    stub({ [GET]: { status: 200, body: { ...CONN, needs_secret: true } } });
    render();
    expect(await screen.findByText(/client secret is missing/)).toBeVisible();
  });

  it("test_when_auth_unavailable_then_message_not_form", async () => {
    stub({
      [GET]: {
        status: 503,
        body: { detail: { code: "sso_auth_unavailable" } },
      },
    });
    render();
    expect(await screen.findByText(/unreachable/)).toBeVisible();
    expect(screen.queryByLabelText("Issuer")).not.toBeInTheDocument();
  });

  it("test_when_auth_down_on_first_load_then_enforcement_can_be_turned_off", async () => {
    const calls = stub({
      [GET]: UNAVAILABLE,
      "PATCH /v1/orgs/o1/sso": { status: 204 },
    });
    render();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Stop requiring single sign-on",
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "no longer required",
    );
    const patch = calls.find((c) => c.key.startsWith("PATCH"));
    expect(JSON.parse(patch!.body!)).toEqual({ enforced: false });
  });

  it("test_when_stop_requiring_fails_then_error_shown", async () => {
    stub({ [GET]: UNAVAILABLE, "PATCH /v1/orgs/o1/sso": { status: 500 } });
    render();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Stop requiring single sign-on",
      }),
    );
    expect(await screen.findByText(/Something went wrong/)).toBeVisible();
  });

  it("test_when_other_read_error_then_no_stop_button", async () => {
    stub({ [GET]: { status: 500 } });
    render();
    expect(await screen.findByText(/Something went wrong/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Stop requiring single sign-on" }),
    ).not.toBeInTheDocument();
  });

  it("test_when_create_then_put_body_sent_and_uris_appear", async () => {
    const calls = stub({
      [GET]: { status: 404, body: { detail: { code: "sso_not_configured" } } },
      "PUT /v1/orgs/o1/sso": { status: 200, body: CONN },
    });
    render();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Issuer"), CONN.issuer);
    await user.type(screen.getByLabelText("Client ID"), "cid");
    await user.type(screen.getByLabelText("Client secret"), "shh");
    await user.type(screen.getByLabelText("Domains"), "acme.com");
    await user.click(screen.getByRole("button", { name: "Create connection" }));
    expect(await screen.findByText(CONN.redirect_uri)).toBeInTheDocument();
    const put = calls.find((c) => c.key.startsWith("PUT"));
    expect(JSON.parse(put!.body!)).toEqual({
      issuer: CONN.issuer,
      client_id: "cid",
      client_secret: "shh",
      domains: ["acme.com"],
    });
  });

  it("test_when_put_422_too_many_domains_then_message", async () => {
    stub({
      [GET]: { status: 404, body: { detail: { code: "sso_not_configured" } } },
      "PUT /v1/orgs/o1/sso": {
        status: 422,
        body: { detail: { code: "sso_too_many_domains" } },
      },
    });
    render();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Issuer"), CONN.issuer);
    await user.type(screen.getByLabelText("Client ID"), "cid");
    await user.type(screen.getByLabelText("Client secret"), "shh");
    await user.type(screen.getByLabelText("Domains"), "acme.com");
    await user.click(screen.getByRole("button", { name: "Create connection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/at most 50/);
  });

  it("test_when_verify_ok_then_posts_and_refetches", async () => {
    const calls = stub({
      [GET]: { status: 200, body: CONN },
      "POST /v1/orgs/o1/sso/domains/acme.com/verify": {
        status: 200,
        body: { verified_at: "2026-12-17T00:00:00Z" },
      },
    });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Verify acme.com" }),
    );
    await waitFor(() =>
      expect(calls.filter((c) => c.key === GET).length).toBe(2),
    );
    expect(calls.some((c) => c.key.startsWith("POST"))).toBe(true);
  });

  it.each([
    [404, "sso_domain_not_claimed", /not part of this connection/],
    [404, "sso_not_configured", /no SSO connection/],
    [409, "sso_txt_not_found", /TXT record was not found/],
    [503, "sso_auth_unavailable", /unreachable/],
  ])("test_when_verify_%s_%s_then_toast", async (status, code, re) => {
    stub({
      [GET]: { status: 200, body: CONN },
      "POST /v1/orgs/o1/sso/domains/acme.com/verify": {
        status,
        body: { detail: { code } },
      },
    });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Verify acme.com" }),
    );
    expect(await screen.findByText(re)).toBeVisible();
  });

  it("test_when_delete_confirmed_then_form_resets", async () => {
    stub({
      [GET]: { status: 200, body: CONN },
      "DELETE /v1/orgs/o1/sso": { status: 204 },
    });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Delete connection" }),
    );
    const buttons = await screen.findAllByRole("button", {
      name: "Delete connection",
    });
    await user.click(buttons[buttons.length - 1]);
    expect(
      await screen.findByRole("button", { name: "Create connection" }),
    ).toBeInTheDocument();
  });

  it("test_when_put_in_flight_then_save_disabled_and_one_request", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const calls = stub({
      [GET]: { status: 404, body: { detail: { code: "sso_not_configured" } } },
      "PUT /v1/orgs/o1/sso": { status: 200, body: CONN },
    });
    const base = vi.mocked(window.fetch).getMockImplementation()!;
    vi.mocked(window.fetch).mockImplementation(async (input, init) => {
      if (init?.method === "PUT") await gate;
      return base(input, init);
    });
    render();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Issuer"), CONN.issuer);
    await user.type(screen.getByLabelText("Client ID"), "cid");
    await user.type(screen.getByLabelText("Client secret"), "shh");
    await user.type(screen.getByLabelText("Domains"), "acme.com");
    await user.click(screen.getByRole("button", { name: "Create connection" }));
    const saving = await screen.findByRole("button", { name: "Saving…" });
    expect(saving).toBeDisabled();
    release();
    await screen.findByText(CONN.redirect_uri);
    expect(calls.filter((c) => c.key.startsWith("PUT")).length).toBe(1);
  });

  it("test_setup_info_names_both_entra_claims", async () => {
    stub({ [GET]: { status: 200, body: CONN } });
    render();
    const note = await screen.findByText(/On Entra, add both/);
    expect(note).toHaveTextContent(
      "add both email and xms_edov as optional ID token claims",
    );
  });

  it.each([
    ["connected", { status: 200, body: CONN }],
    ["not_configured", NOT_CONFIGURED],
  ])(
    "test_when_%s_and_refetch_fails_then_edits_kept_and_error_shown",
    async (_, loaded) => {
      stub({ [GET]: loaded }, [GET, UNAVAILABLE]);
      const client = makeQueryClient();
      render(client);
      const user = userEvent.setup();
      await user.type(await screen.findByLabelText("Client secret"), "shh");
      await client.invalidateQueries();
      expect(
        await screen.findByText(/Could not refresh these settings/),
      ).toBeVisible();
      expect(screen.getByLabelText("Client secret")).toHaveValue("shh");
    },
  );

  it("test_when_save_auth_unavailable_then_may_not_apply_and_refetches", async () => {
    const calls = stub({
      [GET]: { status: 200, body: CONN },
      "PUT /v1/orgs/o1/sso": UNAVAILABLE,
    });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Save changes" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /may not have been applied/,
    );
    await waitFor(() =>
      expect(calls.filter((c) => c.key === GET).length).toBe(2),
    );
  });

  it("test_when_delete_auth_unavailable_then_refetch_shows_lost_secret", async () => {
    stub(
      {
        [GET]: { status: 200, body: CONN },
        "DELETE /v1/orgs/o1/sso": UNAVAILABLE,
      },
      [GET, { status: 200, body: { ...CONN, needs_secret: true } }],
    );
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Delete connection" }),
    );
    const buttons = await screen.findAllByRole("button", {
      name: "Delete connection",
    });
    await user.click(buttons[buttons.length - 1]);
    expect(await screen.findByText(/may not have been applied/)).toBeVisible();
    expect(await screen.findByText(/client secret is missing/)).toBeVisible();
  });

  it("test_when_save_refused_4xx_then_no_refetch_and_error_kept", async () => {
    const calls = stub({
      [GET]: { status: 200, body: CONN },
      "PUT /v1/orgs/o1/sso": {
        status: 409,
        body: { detail: { code: "sso_domain_taken", domain: "acme.com" } },
      },
    });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Save changes" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/acme\.com/);
    expect(calls.filter((c) => c.key === GET).length).toBe(1);
  });

  it("test_when_verified_then_focus_stays_on_the_domain", async () => {
    const [acme, ...rest] = CONN.domains;
    const verified_at = "2026-12-17T00:00:00Z";
    stub(
      {
        [GET]: { status: 200, body: CONN },
        "POST /v1/orgs/o1/sso/domains/acme.com/verify": {
          status: 200,
          body: { verified_at },
        },
      },
      [
        GET,
        {
          status: 200,
          body: { ...CONN, domains: [{ ...acme, verified_at }, ...rest] },
        },
      ],
    );
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Verify acme.com" }),
    );
    await screen.findByText("Verified");
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "acme.com" })).toHaveFocus(),
    );
  });

  it("test_when_saved_then_focus_on_section_heading", async () => {
    stub({
      [GET]: NOT_CONFIGURED,
      "PUT /v1/orgs/o1/sso": { status: 200, body: CONN },
    });
    render();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Issuer"), CONN.issuer);
    await user.type(screen.getByLabelText("Client ID"), "cid");
    await user.type(screen.getByLabelText("Client secret"), "shh");
    await user.type(screen.getByLabelText("Domains"), "acme.com");
    await user.click(screen.getByRole("button", { name: "Create connection" }));
    await screen.findByText(CONN.redirect_uri);
    expect(
      screen.getByRole("heading", { name: "Single sign-on" }),
    ).toHaveFocus();
  });

  it("test_when_deleted_then_focus_on_section_heading", async () => {
    stub({
      [GET]: { status: 200, body: CONN },
      "DELETE /v1/orgs/o1/sso": { status: 204 },
    });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Delete connection" }),
    );
    const buttons = await screen.findAllByRole("button", {
      name: "Delete connection",
    });
    await user.click(buttons[buttons.length - 1]);
    await screen.findByRole("button", { name: "Create connection" });
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Single sign-on" }),
      ).toHaveFocus(),
    );
  });

  it("test_when_copied_then_label_resets", async () => {
    stub({ [GET]: { status: 200, body: CONN } });
    render();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Copy TXT name for acme.com" }),
    );
    expect(await screen.findByText("Copied")).toBeVisible();
    await waitFor(
      () => expect(screen.queryByText("Copied")).not.toBeInTheDocument(),
      { timeout: 3000 },
    );
  });

  it.each(["Cancel", "Delete connection"])(
    "test_when_dialog_closed_by_%s_without_deleting_then_focus_on_delete",
    async (button) => {
      stub({
        [GET]: { status: 200, body: CONN },
        "DELETE /v1/orgs/o1/sso": UNAVAILABLE,
      });
      render();
      const user = userEvent.setup();
      const open = await screen.findByRole("button", {
        name: "Delete connection",
      });
      await user.click(open);
      const dialog = within(await screen.findByRole("dialog"));
      await user.click(dialog.getByRole("button", { name: button }));
      await waitFor(() => expect(open).toHaveFocus());
    },
  );
});
