import { agentPoliciesStatusText } from "@/lib/agent_policies";
import { cn } from "@/lib/utils";

/**
 * Whether the agents' own policies apply: a green dot that beats while they
 * do (a classic project), a grey ring once a `policy.yaml` replaces them.
 * The tooltip says why, in both cases.
 */
export function AgentPolicyStatus({
  enforced,
  className,
}: {
  enforced: boolean;
  className?: string;
}) {
  const text = agentPoliciesStatusText(enforced);
  return (
    <span
      role="img"
      aria-label={enforced ? "Enforced" : "Not enforced"}
      title={text}
      className={cn("relative inline-flex size-2 shrink-0", className)}
    >
      {enforced ? (
        <>
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-60 motion-reduce:animate-none" />
          <span className="relative inline-flex size-2 rounded-full bg-success" />
        </>
      ) : (
        <span className="inline-flex size-2 rounded-full border border-muted-foreground" />
      )}
    </span>
  );
}
