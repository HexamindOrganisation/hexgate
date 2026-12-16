from __future__ import annotations

import logging
from enum import StrEnum
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, Field, field_validator

from hexgate.security.models import AgentVia

_log = logging.getLogger(__name__)

# Hard cap on the serialized system prompt. The dashboard renders the full
# prompt inside a <pre> block; a multi-MB prompt would lock the browser tab.
# 64 KiB is well above any realistic hand-written prompt and still cheap to
# render. Measured in UTF-8 bytes so the limit is meaningful for non-ASCII
# prompts too.
MAX_SYSTEM_PROMPT_BYTES = 64 * 1024
_TRUNCATION_MARKER = "\n\n… [truncated by hexgate register]"

# A skill library is a directory, so an agent can in principle see hundreds.
# Cap what a manifest carries: the dashboard renders the list, and the platform
# writes one row per skill per version.
MAX_SKILLS = 200
MAX_RESOURCES_PER_SKILL = 100

# Guards are authored in a small flat list, but a concatenation mistake could
# balloon it; cap what a manifest carries, mirroring the skills bound. Applied by
# the builder where guards are assigned (post-construction, so a field_validator
# would not run). No dedup: a guard name legitimately repeats across tool scopes
# (a global watcher plus a per-tool variant), so name is not a manifest-unique key
# the way a skill's is — the addressing key is designed with the policy guards block.
MAX_GUARDS = 200

# A contract is hand-written or generated from one model; these bound what a
# badly generated one can put on the manifest the dashboard renders.
MAX_CONTEXT_ATTRIBUTES = 100
MAX_ATTRIBUTE_ENUM_VALUES = 100
MAX_ATTRIBUTE_DESCRIPTION_CHARS = 500


def _truncate[T](value: list[T], limit: int, label: str) -> list[T]:
    """Cap a list at ``limit``, warning on overflow.

    Truncates rather than raises: a manifest that cannot register is worse than
    one that under-reports.
    """
    if len(value) <= limit:
        return value
    _log.warning(
        "%s: %d entries exceeds the %d cap; truncating", label, len(value), limit
    )
    return value[:limit]


def _dedupe_by_name(skills: list[SkillDefinition]) -> list[SkillDefinition]:
    """Keep one skill per name, the last declared winning.

    Frameworks merge skill libraries by concatenation, not by name, so a
    user-level skill overriding a bundled one of the same name arrives as two
    entries — the normal override idiom. The platform carries
    UNIQUE (agent_version_id, name) and would reject the whole registration,
    so collapse here rather than fail at the moment someone merges libraries.

    Last wins because an override is declared after what it overrides. The
    winner keeps the first occurrence's position, so the ordering the manifest
    hash sees stays stable.
    """
    by_name: dict[str, SkillDefinition] = {}
    for skill in skills:
        if skill.name in by_name:
            _log.warning(
                "skill %r declared more than once; keeping the last", skill.name
            )
        by_name[skill.name] = skill
    return list(by_name.values())


# Enable AgentType type checking, without requiring the agents package to be installed
if TYPE_CHECKING:
    from agents import Agent as OpenAIAgent
    from google.adk.agents import Agent as GoogleAgent
    from langgraph.graph.state import CompiledStateGraph as LangChainAgent
    from pydantic_ai import Agent as PydanticAIAgent

    from hexgate.agents.factory import HexgateAgent as HexgateAgent

    AgentType = (
        OpenAIAgent | GoogleAgent | LangChainAgent | PydanticAIAgent | HexgateAgent
    )
else:
    AgentType = object


class AgentFramework(StrEnum):
    """Enum for the framework of an agent."""

    HEXGATE = "hexgate"
    PYDANTIC_AI = "pydantic-ai"
    LANGCHAIN = "langchain"
    GOOGLE = "google"
    OPENAI = "openai"


class AgentManifest(BaseModel):
    """Schema for the manifest of an agent."""

    name: str = Field(description="The name of the agent")
    description: str | None = Field(
        default=None, description="The description of the agent"
    )
    framework: AgentFramework = Field(description="The framework of the agent")
    model: str | None = Field(
        default=None,
        description=(
            "Human-readable identifier of the LLM the agent runs on, when the "
            "framework exposes it. Best-effort: None for raw LangGraph graphs "
            "and for callable / runtime-resolved models we cannot stringify."
        ),
    )
    system_prompt: str | None = Field(
        default=None,
        description=(
            "Resolved system prompt text, when the framework exposes a static "
            "one. None when the prompt is a callable, dynamically composed, "
            "or otherwise not introspectable at registration time. "
            f"Capped at {MAX_SYSTEM_PROMPT_BYTES // 1024} KiB UTF-8 — anything "
            "longer is truncated with a marker so the dashboard can render "
            "it safely."
        ),
    )
    tools: list[ToolDefinition] = Field(description="The tools of the agent")
    skills: list[SkillDefinition] | None = Field(
        default=None,
        description=(
            "Skills discoverable by this agent, when the framework exposes them. "
            "None — not [] — when the framework has no skill concept, so the "
            "manifest hash is unchanged for every agent that has none."
        ),
    )
    subagents: list[SubagentRef] | None = Field(
        default=None,
        description=(
            "Sub-agent reach edges discovered on this agent (name + via), or None "
            "when it has none / the framework hides them in a tool closure. Kept "
            "Optional-None (not []) so an agent with no sub-agents hashes exactly as "
            "before this field existed — content_hash uses exclude_none."
        ),
    )
    guards: list[GuardManifest] | None = Field(
        default=None,
        description=(
            "Guards declared on the agent — before/after-tool plugins the platform "
            "can enable/disable. None — not [] — when none are declared, so the "
            "manifest hash (exclude_none) is unchanged for every agent that has none."
        ),
    )
    attributes_schema: AttributesSchema | None = Field(
        default=None,
        description=(
            "Caller attributes (ctx.*) the agent declares. None — not an empty "
            "schema — when nothing is declared, so the manifest hash (exclude_none) "
            "is unchanged for every agent without a contract."
        ),
    )

    @field_validator("skills")
    @classmethod
    def _normalize_skills(
        cls, value: list[SkillDefinition] | None
    ) -> list[SkillDefinition] | None:
        if value is None:
            return None
        return _truncate(_dedupe_by_name(value), MAX_SKILLS, "skills")

    @field_validator("system_prompt")
    @classmethod
    def _cap_system_prompt(cls, value: str | None) -> str | None:
        if value is None:
            return None
        encoded = value.encode("utf-8")
        if len(encoded) <= MAX_SYSTEM_PROMPT_BYTES:
            return value
        # Trim by bytes, then decode-ignore to land on a codepoint boundary
        # without splitting a multi-byte sequence. Reserve room for the marker.
        budget = MAX_SYSTEM_PROMPT_BYTES - len(_TRUNCATION_MARKER.encode("utf-8"))
        head = encoded[:budget].decode("utf-8", errors="ignore")
        return head + _TRUNCATION_MARKER


class SubagentRef(BaseModel):
    """A reach edge to a sub-agent, as recorded on the manifest.

    Mirrors the policy ``agent.<via>:<name>`` key: ``name`` is the (canonical)
    target agent, ``via`` is the edge kind (``tool`` or ``handoff``). A flat named
    reference, not a nested subtree — each sub-agent is registered as its own agent.

    ``tool_name`` links a ``tool`` edge to the entry in the manifest's ``tools`` that
    carries it (an OpenAI ``as_tool``, a Google ``AgentTool``, a native delegation
    tool), so coverage and lints can tell that tool from an ordinary one. Kept
    ``None`` on a handoff, and when the framework exposes no tool name.
    """

    name: str = Field(description="The canonical name of the target sub-agent")
    via: AgentVia = Field(description="The reach edge kind: 'tool' or 'handoff'")
    tool_name: str | None = Field(
        default=None,
        description="For a 'tool' edge, the name of the tool that reaches the sub-agent",
    )


class GuardManifest(BaseModel):
    """One guard declared on an agent, surfaced so the platform can govern it.

    Built from a runtime :class:`~hexgate.guards.types.Guard` at registration.
    ``kind`` is a display hint (a built-in ``hexgate.plugins`` guard vs the dev's
    own code); what a policy may govern is decided by a guard's presence in the
    manifest, not by ``kind``.
    """

    name: str = Field(description="The guard's label (its function name)")
    position: Literal["before", "after"] = Field(
        description="Runs before decide ('before') or on the tool's result ('after')"
    )
    tool_names: list[str] | None = Field(
        default=None,
        description="Tools it is scoped to; None means every tool",
    )
    observe: bool = Field(
        default=False,
        description="A fail-open watcher that cannot halt or rewrite the call",
    )
    kind: Literal["official", "custom"] = Field(
        description="'official' for a built-in hexgate.plugins guard, else 'custom'"
    )
    plugin_id: str | None = Field(
        default=None,
        description="The hexgate.plugins identifier when official, else None",
    )


AttributeType = Literal["string", "integer", "boolean", "array[string]"]


class AttributeSpec(BaseModel):
    """One declared caller attribute: what a ``ctx.<key>`` reference can read."""

    type: AttributeType = Field(
        description="One of the four ContextAttributeValue shapes"
    )
    required: bool = Field(
        description="False when the field has a default or is nullable"
    )
    enum: list[str] | None = Field(
        default=None, description="Allowed values, from a Literal of strings"
    )
    description: str | None = Field(
        default=None, description="Developer free text; untrusted downstream"
    )


class AttributesSchema(BaseModel):
    """The caller attributes an agent declares it is sent.

    An empty ``attributes`` means "sends none". It is not the same as an agent
    with no contract (``AgentManifest.attributes_schema is None``).
    """

    attributes: dict[str, AttributeSpec] = Field(default_factory=dict)


class ToolDefinition(BaseModel):
    """Schema for a tool definition."""

    name: str = Field(description="The name of the tool")
    description: str = Field(description="The description of the tool")
    input_schema: InputSchema = Field(description="The parameters of the tool")


class SkillResources(BaseModel):
    """L3 contents of a skill, by name.

    ``None`` on ``SkillDefinition.resources`` means the framework does not
    enumerate resources at all; an instance with empty lists means it does and
    the skill ships none.
    """

    references: list[str] = Field(default_factory=list)
    assets: list[str] = Field(default_factory=list)
    scripts: list[str] = Field(default_factory=list)

    @field_validator("references", "assets", "scripts")
    @classmethod
    def _cap(cls, value: list[str]) -> list[str]:
        return _truncate(value, MAX_RESOURCES_PER_SKILL, "skill resources")


class SkillDefinition(BaseModel):
    """One skill available to an agent, as discovered at registration."""

    name: str = Field(
        description=(
            "Skill name, unique within the agent — duplicates are collapsed "
            "at validation, the last declared winning"
        )
    )
    description: str = Field(
        description="What the skill does and when the model should use it"
    )
    source: str | None = Field(
        default=None,
        description="Skill library the skill came from (directory path or label)",
    )
    resources: SkillResources | None = Field(
        default=None,
        description=(
            "L3 contents, when the framework enumerates them. None means it "
            "does not — distinct from an instance with empty lists, which "
            "means the skill ships no resources."
        ),
    )
    allowed_tools: list[str] = Field(
        default_factory=list,
        description=(
            "agentskills.io 'allowed-tools' frontmatter. Advisory metadata the "
            "frameworks parse but do not enforce — recorded so an operator can "
            "compare it against the policy, never read as a control."
        ),
    )
    additional_tools: list[str] = Field(
        default_factory=list,
        description=(
            "Tools this skill exposes once activated (ADK "
            "'adk_additional_tools'). Non-empty means the agent's callable "
            "tool surface grows at runtime."
        ),
    )
    content_hash: str | None = Field(
        default=None, description="sha256 of the SKILL.md body, for drift detection"
    )


class InputSchema(BaseModel):
    """Schema for a tool's input parameters."""

    properties: dict[str, InputProperty] = Field(
        description="The properties of the tool"
    )
    required: list[str] = Field(description="The required properties of the tool")


class InputProperty(BaseModel):
    """A single property within a tool's input schema."""

    title: str = Field(description="The title of the property")
    type: str = Field(description="The type of the property")


def json_schema_type(prop: object) -> str:
    """The type of a JSON Schema property, defaulting to ``"string"``.

    An optional argument (``amount: float | None``) has no top-level ``type``:
    pydantic writes ``anyOf: [{"type": "number"}, {"type": "null"}]`` and some
    MCP servers write ``"type": ["number", "null"]``. Its type is the one
    non-null branch's, so an optional number is recorded as a number.
    """
    if not isinstance(prop, dict):
        return "string"
    t = prop.get("type")
    if isinstance(t, list):
        t = next((x for x in t if x != "null"), None)
    if isinstance(t, str):
        return t.lower()
    for key in ("anyOf", "oneOf"):
        branches = prop.get(key)
        if isinstance(branches, list):
            kinds = [json_schema_type(b) for b in branches if b != {"type": "null"}]
            if kinds:
                return kinds[0]
    return "string"
