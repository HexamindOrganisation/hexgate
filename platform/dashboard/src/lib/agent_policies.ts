/**
 * The agents' own policies, as the Policies page shows them: each agent's
 * `policy_yaml`, generated from its tools when it first registered. A classic
 * project (no `policy.yaml`) enforces them; a composed one keeps them as
 * fallbacks only. The page lists them under the files and opens one, read
 * only, in an editor tab of its own.
 *
 * A tab names a file by its path; an agent's policy gets a key no path can
 * take, so the two never mix in the tabs.
 */
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { ENTRY_FILE } from "@/lib/file_tree";

const AGENT_TAB = "agent:";

/** The tab key of `agent`'s own policy. */
export function agentPolicyTab(agent: string): string {
  return `${AGENT_TAB}${agent}`;
}

/** The agent a tab key shows the own policy of; null for a file's tab. */
export function agentOfTab(tab: string | null): string | null {
  return tab?.startsWith(AGENT_TAB) ? tab.slice(AGENT_TAB.length) : null;
}

/** Why the agents' own policies apply, or don't, in a tooltip's words. */
export function agentPoliciesStatusText(enforced: boolean): string {
  return enforced
    ? `Enforced: this project has no ${ENTRY_FILE}, so each agent applies its own policy.`
    : `Not enforced: this project's ${ENTRY_FILE} applies to every agent. Each agent keeps its own policy as a fallback only.`;
}

/** The project's agents, their own policies included: the same list (and
 * cache entry) the other agent pages read. */
export function useProjectAgents(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["agents", projectId],
    queryFn: () => api.listAgents(projectId as string),
    enabled: !!projectId && enabled,
  });
}
