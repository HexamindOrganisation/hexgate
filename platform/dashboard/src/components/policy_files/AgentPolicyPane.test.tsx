/**
 * AgentPolicyPane: an agent's own policy, read only, with the note that a
 * policy.yaml would replace it; while the list loads, and once the agent is
 * gone, it says so instead.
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
  it("shows the agent's policy read only, under the note", () => {
    render(
      <AgentPolicyPane name="support_bot" agent={AGENT} loading={false} />,
    );
    expect(screen.getByText(/own policy, read only/)).toBeInTheDocument();
    const editor = screen.getByLabelText("policy editor");
    expect(editor).toHaveValue("version: 1\n");
    expect(editor).toHaveAttribute("readonly");
  });

  it("says it is loading, then that the agent is gone", () => {
    const { rerender } = render(
      <AgentPolicyPane name="support_bot" agent={undefined} loading />,
    );
    expect(screen.getByText(/Loading the agent's policy/)).toBeInTheDocument();
    rerender(
      <AgentPolicyPane name="support_bot" agent={undefined} loading={false} />,
    );
    expect(screen.getByText(/no longer in the project/)).toBeInTheDocument();
  });
});
