/**
 * TestPanel tests — the decision tester drives the role/agent form and posts
 * the default sample call to `/policy/test`, rendering the verdict (with its
 * reason, violations, and hint). Covers the allow path, an error path, the
 * two disabled states (no roles / doesn't resolve), and an agent the policy
 * does not declare (#470).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { PolicyTestResponse } from "@/lib/api";
import { TestPanel } from "./TestPanel";
import { renderWithProviders } from "@/test/render";

function stubTest(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const spy = vi.fn();
  vi.spyOn(window, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      spy(String(input), init);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    },
  );
  return spy;
}

function renderPanel(props: Partial<Parameters<typeof TestPanel>[0]> = {}) {
  return renderWithProviders(
    <TestPanel
      projectId="p1"
      roleNames={["support", "billing"]}
      draft={null}
      resolves
      {...props}
    />,
  );
}

afterEach(() => vi.restoreAllMocks());

describe("TestPanel", () => {
  it("posts the sample call and renders an ALLOW verdict", async () => {
    const verdict: PolicyTestResponse = {
      outcome: "allow",
      reason: "within refund limit",
      violations: [],
      hint: "looks good",
      agent_declared: true,
      declared_agents: ["*"],
    };
    const spy = stubTest(verdict);
    renderPanel();

    await userEvent.click(screen.getByRole("button", { name: /check/i }));

    await waitFor(() => expect(screen.getByText("ALLOW")).toBeInTheDocument());
    expect(screen.getByText("within refund limit")).toBeInTheDocument();
    expect(screen.getByText("looks good")).toBeInTheDocument();
    const [url, init] = spy.mock.calls[0];
    expect(url).toContain("/v1/projects/p1/policy/test");
    expect(init?.method).toBe("POST");
    const sent = JSON.parse(init.body as string);
    expect(sent).toMatchObject({ role: "support", tool: "refund_order" });
  });

  it("sends the open draft as a one-element drafts list", async () => {
    const spy = stubTest({ outcome: "allow", violations: [] });
    const draft = { name: "policy.yaml", content: "tools: {}" };
    renderPanel({ draft });

    await userEvent.click(screen.getByRole("button", { name: /check/i }));

    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(JSON.parse(spy.mock.calls[0][1].body).drafts).toEqual([draft]);
  });

  it("renders a DENY verdict with its violations", async () => {
    stubTest({
      outcome: "deny",
      reason: "over the cap",
      violations: ["args.amount <= 100"],
      hint: null,
    });
    renderPanel();
    await userEvent.click(screen.getByRole("button", { name: /check/i }));
    await waitFor(() => expect(screen.getByText("DENY")).toBeInTheDocument());
    expect(screen.getByText(/args\.amount <= 100/)).toBeInTheDocument();
  });

  it("shows an error when the evaluation fails", async () => {
    stubTest({ detail: "could not resolve policy" }, 422);
    renderPanel();
    await userEvent.click(screen.getByRole("button", { name: /check/i }));
    await waitFor(() =>
      expect(screen.getByText("could not resolve policy")).toBeInTheDocument(),
    );
  });

  it("tests the generic agent when the agent field is left empty", async () => {
    const spy = stubTest({ outcome: "allow", violations: [] });
    renderPanel();
    await userEvent.clear(screen.getByPlaceholderText("*"));

    await userEvent.click(screen.getByRole("button", { name: /check/i }));

    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(JSON.parse(spy.mock.calls[0][1].body as string).agent).toBe("*");
  });

  it("selects a different role before testing", async () => {
    const spy = stubTest({
      outcome: "allow",
      reason: null,
      violations: [],
      hint: null,
    });
    renderPanel();
    await userEvent.selectOptions(screen.getByRole("combobox"), "billing");
    await userEvent.click(screen.getByRole("button", { name: /check/i }));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const sent = JSON.parse(spy.mock.calls[0][1].body as string);
    expect(sent.role).toBe("billing");
  });

  describe("when the tested agent is not declared", () => {
    const generic = {
      outcome: "allow",
      reason: null,
      violations: [],
      hint: null,
      agent_declared: false,
      declared_agents: ["*", "billing_bot", "triage_bot"],
    } satisfies PolicyTestResponse;

    async function testAs(agent: string) {
      const field = screen.getByPlaceholderText("*");
      await userEvent.clear(field);
      await userEvent.type(field, agent);
      await userEvent.click(screen.getByRole("button", { name: /check/i }));
    }

    it("says the verdict is the generic one and lists the declared agents", async () => {
      stubTest(generic);
      renderPanel();

      await testAs("biling_bot");

      const warning = await screen.findByRole("status");
      expect(warning).toHaveTextContent(
        "biling_bot is not declared in this policy",
      );
      expect(warning).toHaveTextContent("generic * one");
      for (const name of ["*", "billing_bot", "triage_bot"]) {
        expect(screen.getByRole("button", { name })).toBeInTheDocument();
      }
      // The verdict stays: it is what the agent would get at run time.
      expect(screen.getByText("ALLOW")).toBeInTheDocument();
    });

    it("tests a declared agent picked from the list in its place", async () => {
      const spy = stubTest(generic);
      renderPanel();
      await testAs("biling_bot");

      await userEvent.click(
        await screen.findByRole("button", { name: "billing_bot" }),
      );

      await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
      const sent = JSON.parse(spy.mock.calls[1][1].body as string);
      expect(sent).toMatchObject({ agent: "billing_bot", role: "support" });
      expect(screen.getByPlaceholderText("*")).toHaveValue("billing_bot");
    });

    it("warns about nothing when the agent is declared", async () => {
      stubTest({ ...generic, agent_declared: true });
      renderPanel();

      await testAs("billing_bot");

      await waitFor(() =>
        expect(screen.getByText("ALLOW")).toBeInTheDocument(),
      );
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
  });

  it("degrades (no crash) on an unknown outcome from the server", async () => {
    // Schema drift: an outcome the client's OUTCOME map doesn't know.
    stubTest({
      outcome: "quarantine",
      reason: "held for review",
      violations: [],
      hint: null,
    } as unknown as PolicyTestResponse);
    renderPanel();
    await userEvent.click(screen.getByRole("button", { name: /check/i }));
    // Renders the raw outcome (uppercased) instead of throwing.
    await waitFor(() =>
      expect(screen.getByText("QUARANTINE")).toBeInTheDocument(),
    );
    expect(screen.getByText("held for review")).toBeInTheDocument();
  });

  it("is disabled and prompts to declare a role when none exist", () => {
    renderPanel({ roleNames: [] });
    expect(screen.getByText(/Declare a role/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /check/i })).toBeDisabled();
  });

  it("is disabled with a doesn't-resolve message", () => {
    renderPanel({ resolves: false });
    expect(screen.getByText(/doesn't currently resolve/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /check/i })).toBeDisabled();
  });
});
