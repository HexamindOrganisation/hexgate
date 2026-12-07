import { Bot } from "lucide-react";

import type { AgentRead } from "@/lib/api";
import { ENTRY_FILE } from "@/lib/file_tree";
import { PolicyEditor } from "@/components/PolicyEditor";

/**
 * An agent's own policy, read only: what the agent enforces on a classic
 * project (no `policy.yaml`). A note above says so, and that a `policy.yaml`
 * would replace it; the editor below shows the stored YAML, highlighted as a
 * policy file is.
 */
export function AgentPolicyPane({
  name,
  agent,
  loading,
}: {
  name: string;
  /** The agent, once the list has loaded; undefined while it loads or when
   * the agent is gone. */
  agent: AgentRead | undefined;
  loading: boolean;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start gap-2 border-b border-border bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
        <Bot className="mt-0.5 size-3.5 shrink-0" />
        <p>
          <span className="font-medium text-foreground">{name}</span>
          &apos;s own policy, read only. The agent enforces it while this
          project has no <span className="font-mono">{ENTRY_FILE}</span>; a{" "}
          <span className="font-mono">{ENTRY_FILE}</span> replaces it.
        </p>
      </div>
      {agent ? (
        <PolicyEditor
          value={agent.policy_yaml}
          onChange={() => {}}
          readOnly
          className="flex-1 overflow-hidden"
        />
      ) : (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {loading
            ? "Loading the agent's policy…"
            : "This agent is no longer in the project."}
        </p>
      )}
    </div>
  );
}
