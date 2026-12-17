/** Role whose policy applies when the caller has no role, or an unknown one. */
export const DEFAULT_ROLE_NAME = "default";

/** The single entrypoint the Hexgate compiler emits. */
export const DEFAULT_ENTRYPOINT = "hexgate/policy/decision";

/** Input roots for usage counters, always present in the engine input. */
export const AGENT_USAGE_ROOT = "agent_usage";
export const USER_USAGE_ROOT = "user_usage";
