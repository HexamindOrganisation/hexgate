import { describe, expect, it } from "vitest";

import { agentOfTab, agentPolicyTab } from "./agent_policies";

describe("agent policy tabs", () => {
  it("gives back the agent a tab key names", () => {
    expect(agentOfTab(agentPolicyTab("support_bot"))).toBe("support_bot");
  });

  it("never reads a file's path as an agent's tab, whatever its name", () => {
    // Nothing stops a file from being named so.
    expect(agentOfTab("agent:x.yaml")).toBeNull();
    expect(agentOfTab("caps/refunds.yaml")).toBeNull();
    expect(agentOfTab(null)).toBeNull();
  });
});
