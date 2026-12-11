/**
 * AgentPolicyPane: an agent's own policy, read only, with a note and a dot
 * saying whether it applies (classic project) or is only kept as a fallback
 * (a policy.yaml applies); while the list loads, and once the agent is gone,
 * it says so instead.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { AgentPolicyPane } from "./AgentPolicyPane";

vi.mock("@/components/PolicyEditor", () => ({
  PolicyEditor: ({
    value,
    readOnly,
  }: {
    value: string;
    readOnly?: boolean;
  }) => (
    <textarea aria-label="policy editor" value={value} readOnly={readOnly} />
  ),
}));

const AGENT = {
  id: "a1",
  name: "support_bot",
  agent_yaml: "name: support_bot\n",
  policy_yaml: "version: 1\n",
  system_md: "",
  updated_at: "2026-01-01T00:00:00Z",
};

describe("AgentPolicyPane", () => {
  it("shows the agent's policy read only, enforced on a classic project", () => {
    render(
      <AgentPolicyPane
        name="support_bot"
        agent={AGENT}
        loading={false}
        enforced
      />,
    );
    expect(screen.getByText(/The agent enforces it/)).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Enforced" })).toHaveAttribute(
      "title",
      expect.stringMatching(/^Enforced: this project has no policy.yaml/),
    );
    const editor = screen.getByLabelText("policy editor");
    expect(editor).toHaveValue("version: 1\n");
    expect(editor).toHaveAttribute("readonly");
  });

  it("says it is only a fallback once a policy.yaml applies", () => {
    render(
      <AgentPolicyPane
        name="support_bot"
        agent={AGENT}
        loading={false}
        enforced={false}
      />,
    );
    expect(screen.getByText(/Kept as its fallback/)).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Not enforced" })).toHaveAttribute(
      "title",
      expect.stringMatching(/^Not enforced: this project's policy.yaml/),
    );
  });

  it("says it is loading, then that the agent is gone", () => {
    const { rerender } = render(
      <AgentPolicyPane name="support_bot" agent={undefined} loading enforced />,
    );
    expect(screen.getByText(/Loading the agent's policy/)).toBeInTheDocument();
    rerender(
      <AgentPolicyPane
        name="support_bot"
        agent={undefined}
        loading={false}
        enforced
      />,
    );
    expect(screen.getByText(/no longer in the project/)).toBeInTheDocument();
  });

  it("says the list failed to load, not that the agent is gone", () => {
    render(
      <AgentPolicyPane
        name="support_bot"
        agent={undefined}
        loading={false}
        failed
        enforced
      />,
    );
    expect(
      screen.getByText("Couldn't load the agent's policy."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/no longer in the project/)).toBeNull();
  });

  it("says neither enforced nor not while the project's files are unknown", () => {
    render(
      <AgentPolicyPane
        name="support_bot"
        agent={AGENT}
        loading={false}
        enforced={null}
      />,
    );
    expect(
      screen.getByText(/generated policy, read only\.$/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/enforces it|Not enforced/)).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("says an empty policy is empty, rather than an empty editor", () => {
    render(
      <AgentPolicyPane
        name="support_bot"
        agent={{ ...AGENT, policy_yaml: "  \n" }}
        loading={false}
        enforced
      />,
    );
    expect(
      screen.getByText("Its policy is empty, so every tool call is denied."),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("policy editor")).toBeNull();
  });
});
