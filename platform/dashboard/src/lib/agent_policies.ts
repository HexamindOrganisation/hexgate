/**
 * The agents' own policies, as the Policies page shows them on a classic
 * project (no `policy.yaml`): each agent enforces the `policy_yaml` stored on
 * it, generated from its tools when it first registered. The page lists them
 * under the files and opens one, read only, in an editor tab of its own.
 *
 * A tab names a file by its path; an agent's policy gets a key no path can
 * take, so the two never mix in the tabs.
 */
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

const AGENT_TAB = "agent:";

/** The tab key of `agent`'s own policy. */
export function agentPolicyTab(agent: string): string {
  return `${AGENT_TAB}${agent}`;
}

/** The agent a tab key shows the own policy of; null for a file's tab. */
export function agentOfTab(tab: string | null): string | null {
  return tab?.startsWith(AGENT_TAB) ? tab.slice(AGENT_TAB.length) : null;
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
