"""Public package surface for hexgate."""

from hexgate.agents.enumeration import SubagentLink, enumerate_subagents
from hexgate.agents.factory import (
    create_agent,
    enforce_policy,
    invoke_agent,
    stream_agent,
    stream_agent_raw,
)
from hexgate.agents.loader import (
    clear_registered_agents,
    list_available_agents,
    list_local_agents,
    list_registered_agents,
    load_agent,
    load_hexgate_agent,
    load_local_agent,
    load_registered_agent,
    register_agent_factory,
    unregister_agent_factory,
)
from hexgate.agents.subagents import SubagentEdge
from hexgate.cloud import HexgateClient, HexgateConfig
from hexgate.guards import after_tool, attach_guards, before_tool
from hexgate.manifest import (
    AgentManifest,
    SkillDefinition,
    SkillResources,
    attach_attributes_schema,
    create_manifest,
)
from hexgate.runtime import (
    ContextAttributeValue,
    HexgateContext,
    LocalWorkspace,
    ToolUseContext,
    Workspace,
)
from hexgate.security import (
    AgentPolicy,
    C,
    PolicyBuilder,
    RolePolicyBuilder,
    assert_allows,
    assert_denies,
    assert_needs_approval,
)
from hexgate.tools import (
    agent_tool,
    bash,
    edit_file,
    glob,
    grep,
    read_file,
    write_file,
)

__all__ = [
    "AgentManifest",
    "AgentPolicy",
    "C",
    "PolicyBuilder",
    "RolePolicyBuilder",
    "SkillDefinition",
    "SkillResources",
    "SubagentEdge",
    "SubagentLink",
    "enumerate_subagents",
    "assert_allows",
    "assert_denies",
    "assert_needs_approval",
    "ContextAttributeValue",
    "HexgateClient",
    "HexgateConfig",
    "HexgateContext",
    "LocalWorkspace",
    "ToolUseContext",
    "Workspace",
    "after_tool",
    "agent_tool",
    "attach_attributes_schema",
    "attach_guards",
    "before_tool",
    "bash",
    "edit_file",
    "clear_registered_agents",
    "create_agent",
    "create_manifest",
    "enforce_policy",
    "glob",
    "grep",
    "invoke_agent",
    "list_available_agents",
    "list_local_agents",
    "list_registered_agents",
    "load_agent",
    "load_hexgate_agent",
    "load_local_agent",
    "load_registered_agent",
    "register_agent_factory",
    "read_file",
    "stream_agent",
    "stream_agent_raw",
    "unregister_agent_factory",
    "write_file",
]


def __getattr__(name: str) -> object:
    from hexgate.tools._relocated import RELOCATED_TOOLS, relocated_import_error

    if name in RELOCATED_TOOLS:
        raise relocated_import_error(name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
