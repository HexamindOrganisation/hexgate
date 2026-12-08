import { Bot } from "lucide-react";

import type { AgentRead } from "@/lib/api";
import { ENTRY_FILE } from "@/lib/file_tree";
import { PolicyEditor } from "@/components/PolicyEditor";
import { AgentPolicyStatus } from "./AgentPolicyStatus";

/**
 * An agent's own policy, read only. On a classic project (no `policy.yaml`)
 * the agent enforces it; once a `policy.yaml` applies, it is only the agent's
 * fallback, kept here as a reference. The note above says which, beside the
 * same dot as the tree's; the editor below shows the stored YAML,
 * highlighted as a policy file is.
 */
export function AgentPolicyPane({
  name,
  agent,
  loading,
  enforced,
}: {
  name: string;
  /** The agent, once the list has loaded; undefined while it loads or when
   * the agent is gone. */
  agent: AgentRead | undefined;
  loading: boolean;
  /** Whether the agents' own policies apply (no `policy.yaml`). */
  enforced: boolean;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start gap-2 border-b border-border bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
        <Bot className="mt-0.5 size-3.5 shrink-0" />
        <p className="min-w-0 flex-1">
          <span className="font-medium text-foreground">{name}</span>
          &apos;s own policy, read only.{" "}
          {enforced ? (
            <>
              The agent enforces it while this project has no{" "}
              <span className="font-mono">{ENTRY_FILE}</span>; a{" "}
              <span className="font-mono">{ENTRY_FILE}</span> replaces it.
            </>
          ) : (
            <>
              Not enforced: this project&apos;s{" "}
              <span className="font-mono">{ENTRY_FILE}</span> applies to the
              agent instead. Kept as its fallback, for reference.
            </>
          )}
        </p>
        <AgentPolicyStatus enforced={enforced} className="mt-1" />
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
