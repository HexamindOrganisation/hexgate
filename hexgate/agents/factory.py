"""Create thin LangChain agent helpers for hexgate."""

from __future__ import annotations

import asyncio
import logging
import os
import re
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, Self, TypeAlias

if TYPE_CHECKING:
    # Seam-attribute types referenced only in annotations. Imported under
    # TYPE_CHECKING to avoid the runtime cycle (security.* and cloud.* both
    # eventually import from this module).
    from hexgate.cloud.client import HexgateClient
    from hexgate.guards.types import Guard, GuardObserver
    from hexgate.manifest.attributes import AttributesSchemaSource
    from hexgate.security.agent_gate import AgentGate
    from hexgate.security.bans import BanGate
    from hexgate.security.binding import PolicyBinding
    from hexgate.security.enforcer import DecisionObserver, PolicyEnforcer
    from hexgate.security.source import PolicySource

from langchain.agents import create_agent as create_langchain_agent
from langchain.agents.middleware.types import AgentMiddleware
from langchain.agents.structured_output import ResponseFormat
from langchain_core.caches import BaseCache
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import BaseMessage
from langchain_core.messages.system import SystemMessage
from langchain_core.runnables.schema import StreamEvent as LangChainStreamEvent
from langchain_core.tools import BaseTool
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph.state import CompiledStateGraph
from langgraph.store.base import BaseStore
from pydantic import BaseModel

from hexgate.adapters._common import aprepare_run
from hexgate.agents.subagents import SubagentEdge

# BC re-export — canonical home is hexgate.approvals (framework-agnostic).
from hexgate.approvals import ApprovalHandler  # noqa: F401 — re-export
from hexgate.config.env import platform_of, resolve_api_key
from hexgate.runtime import (
    LocalWorkspace,
    ToolUseContext,
    Workspace,
    get_current_context,
    reset_current_tool_use_context,
    run_scope,
    set_current_tool_use_context,
)
from hexgate.security.naming import canonical_name
from hexgate.streaming import StreamEvent, new_root_run_id, normalize_langchain_events
from hexgate.tracing.langfuse import (
    CallbackHandler,
    get_langfuse_handler,
    get_langfuse_runnable_config,
    observe,
)

LangChainAgentGraph: TypeAlias = CompiledStateGraph
ToolSpec: TypeAlias = BaseTool | Callable[..., Any] | dict[str, Any]
AgentState: TypeAlias = dict[str, Any]
AgentInput: TypeAlias = str | Sequence[object] | Mapping[str, object] | BaseModel
DEFAULT_SYSTEM_PROMPT = (
    "You are a helpful assistant built on a tool-using agent runtime.\n\n"
    "Your job is to answer clearly and directly, using the tools available to "
    "you only when they materially improve accuracy.\n\n"
    "Guidelines:\n"
    "- Use tools when a task needs information or an action you can't do from "
    "context alone.\n"
    "- Prefer the fewest tool calls needed.\n"
    "- Keep answers concise and well supported.\n"
    "- Do not mention internal traces or runtime mechanics.\n"
)


def _build_langchain_agent(
    model: str | BaseChatModel,
    tools: Sequence[ToolSpec],
    system_prompt: str | SystemMessage | None,
    *,
    middleware: Sequence[AgentMiddleware[Any, Any]] = (),
    response_format: ResponseFormat[Any] | type[Any] | dict[str, Any] | None = None,
    state_schema: type[Any] | None = None,
    context_schema: type[Any] | None = None,
    checkpointer: BaseCheckpointSaver | None = None,
    store: BaseStore | None = None,
    interrupt_before: list[str] | None = None,
    interrupt_after: list[str] | None = None,
    debug: bool = False,
    name: str | None = None,
    cache: BaseCache[Any] | None = None,
) -> LangChainAgentGraph:
    """Build the underlying LangChain compiled graph."""
    return create_langchain_agent(
        model=model,
        tools=tools,
        system_prompt=system_prompt,
        middleware=middleware,
        response_format=response_format,
        state_schema=state_schema,
        context_schema=context_schema,
        checkpointer=checkpointer,
        store=store,
        interrupt_before=interrupt_before,
        interrupt_after=interrupt_after,
        debug=debug,
        name=name,
        cache=cache,
    )


def _resolve_prompt_path(prompt_path: str | Path) -> Path:
    """Resolve a prompt path relative to the package root when needed."""
    path = Path(prompt_path)
    if path.is_absolute():
        return path
    if path.exists():
        return path
    return Path(__file__).parent.parent / path


def load_system_prompt(system_prompt: str | Path | None) -> str | None:
    """Load prompt contents when the input refers to a prompt file."""
    if system_prompt is None:
        return None
    if isinstance(system_prompt, Path):
        return _resolve_prompt_path(system_prompt).read_text(encoding="utf-8")
    if system_prompt.endswith((".txt", ".jinja", ".md")):
        return _resolve_prompt_path(system_prompt).read_text(encoding="utf-8")
    return system_prompt


def _coerce_message_text(content: object) -> str | None:
    """Return readable text content from a message-like payload."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return None

    parts: list[str] = []
    for item in content:
        if isinstance(item, str):
            parts.append(item)
            continue
        if not isinstance(item, dict):
            continue
        text = item.get("text")
        if isinstance(text, str):
            parts.append(text)
    return "".join(parts) or None


def _extract_query_from_messages(messages: Sequence[object]) -> str:
    """Return the last user message text from a message list when possible."""
    for message in reversed(messages):
        if isinstance(message, BaseMessage):
            if getattr(message, "type", None) != "human":
                continue
            text = _coerce_message_text(message.content)
            if text:
                return text
            continue
        if isinstance(message, Mapping):
            role = message.get("role")
            if role not in {"user", "human"}:
                continue
            text = _coerce_message_text(message.get("content"))
            if text:
                return text
            continue
        if (
            isinstance(message, tuple)
            and len(message) >= 2
            and message[0] in {"user", "human"}
        ):
            text = _coerce_message_text(message[1])
            if text:
                return text
    return ""


def normalize_input(input: AgentInput) -> AgentState:
    """Normalize wrapper-friendly input into LangChain agent state."""
    if isinstance(input, str):
        return {"messages": [{"role": "user", "content": input}]}
    if isinstance(input, BaseModel):
        return dict(input.model_dump(exclude_none=True))
    if isinstance(input, Mapping):
        return dict(input)
    return {"messages": list(input)}


def extract_input_text(input: AgentInput) -> str:
    """Extract readable user text from wrapper-friendly input."""
    if isinstance(input, str):
        return input
    if isinstance(input, BaseModel):
        return extract_input_text(input.model_dump(exclude_none=True))
    if isinstance(input, Mapping):
        query = input.get("query")
        if isinstance(query, str):
            return query
        messages = input.get("messages")
        if isinstance(messages, Sequence) and not isinstance(messages, str):
            return _extract_query_from_messages(messages)
        return ""
    return _extract_query_from_messages(input)


# One-shot dedupe for the "local agent with active context scope" warning
# inside `_resolve_user_facts`. The dashboard playground hits this once
# per turn (and the platform-served sessions never hit it at all), so
# without a flag the warning floods the log on every chat message.
_warned_local_agent_user_scope: bool = False


def _resolve_user_facts(agent: HexgateAgent) -> dict[str, list[str | int]] | None:
    """Lazily attenuate when a :class:`HexgateContext` scope is active.

    Returns the extracted facts dict for the active context, or ``None`` if
    no context scope is in play, the agent isn't cloud-bound, or attenuation
    fails (logged as a warning — the agent runs without facts and any
    predicate requiring them will fail-closed).
    """
    from hexgate.runtime.context import get_current_context

    context = get_current_context()
    if context is None:
        return None
    client = agent.hexgate_client
    if client is None:
        # Local agent or test stub — a context scope is set but there's nothing
        # to attenuate against. Surface a *single* warning so devs see why their
        # `requires_user` predicate isn't firing on a local-loaded agent, then
        # stay quiet: every subsequent turn would re-fire the same message
        # otherwise (3-5x per chat session in the dashboard playground was
        # the symptom).
        global _warned_local_agent_user_scope
        if not _warned_local_agent_user_scope:
            import logging

            logging.getLogger(__name__).warning(
                "HexgateContext scope active but agent has no hexgate_client; "
                "biscuit_facts will be empty (use load_hexgate_agent for "
                "attenuation). Subsequent occurrences in this process are "
                "suppressed."
            )
            _warned_local_agent_user_scope = True
        return None
    from hexgate.cloud.attenuate import attenuate_for_user
    from hexgate.cloud.biscuit import (
        TokenError,
        TokenSignatureError,
        extract_facts,
        parse_envelope,
    )

    try:
        pub = client.public_key_bytes()
        child_envelope = attenuate_for_user(
            client.config.api_key,
            pub,
            user=context.user_id,
            # Only the first role is attested; the enforcer evaluates them all.
            # See attenuate_for_user's docstring for why closing that is its own
            # change.
            role=context.user_roles[0] if context.user_roles else None,
            ttl_seconds=context.ttl_seconds,
        )
        _, _, biscuit_b64 = parse_envelope(child_envelope)
        return extract_facts(biscuit_b64, pub)
    except (TokenError, TokenSignatureError) as exc:
        import logging

        logging.getLogger(__name__).warning(
            "user-scope attenuation failed: %s; agent runs without facts", exc
        )
        return None


def _resolve_tool_use_context(
    agent: HexgateAgent,
    tool_use_context: ToolUseContext | None,
) -> ToolUseContext:
    """Return the runtime tool context for a run.

    Resolution order for the workspace:
    1. ``tool_use_context.workspace`` — caller-supplied at invocation time.
    2. ``agent.workspace`` — wired in at ``create_agent(...)``-time.
    3. ``LocalWorkspace(Path.cwd())`` — last-resort default.

    When ``tool_use_context`` is None and a
    :class:`~hexgate.runtime.HexgateContext` scope is active, this also runs
    lazy biscuit attenuation against the agent's bound ``hexgate_client`` and
    folds the resulting facts into the fresh context. An explicit
    ``tool_use_context`` argument always wins — that's how callers pass their
    own facts in (e.g. tests, or production code that wants to bypass the
    context scope for a specific call).
    """
    agent_name = canonical_name(getattr(agent, "name", None))
    agent_workspace = getattr(agent, "workspace", None)
    fallback_workspace = agent_workspace or LocalWorkspace(Path.cwd())
    if tool_use_context is not None:
        if tool_use_context.agent_name is None:
            tool_use_context.agent_name = agent_name
        if tool_use_context.workspace is None:
            tool_use_context.workspace = fallback_workspace
        return tool_use_context
    return ToolUseContext(
        workspace=fallback_workspace,
        agent_name=agent_name,
        biscuit_facts=_resolve_user_facts(agent),
    )


class HexgateAgent:
    """A small wrapper around a LangChain agent graph with room for layering."""

    def __init__(
        self,
        *,
        graph: LangChainAgentGraph,
        model: str | BaseChatModel,
        tools: Sequence[ToolSpec],
        system_prompt: str | SystemMessage | None,
        middleware: Sequence[AgentMiddleware[Any, Any]] = (),
        response_format: ResponseFormat[Any] | type[Any] | dict[str, Any] | None = None,
        state_schema: type[Any] | None = None,
        context_schema: type[Any] | None = None,
        checkpointer: BaseCheckpointSaver | None = None,
        store: BaseStore | None = None,
        interrupt_before: list[str] | None = None,
        interrupt_after: list[str] | None = None,
        debug: bool = False,
        name: str | None = None,
        cache: BaseCache[Any] | None = None,
        workspace: Workspace | None = None,
        binding: PolicyBinding | None = None,
        hexgate_client: HexgateClient | None = None,
        ban_gate: BanGate | None = None,
        agent_gate: AgentGate | None = None,
        attributes_schema: AttributesSchemaSource | None = None,
    ) -> None:
        # Private: run only via ainvoke/astream_events, which apply policy
        # refresh + the ban gate. Reaching self._graph directly skips both.
        self._graph = graph
        # Local import: hexgate.adapters.langchain's package __init__ pulls in
        # tools.py -> agents.approvals -> agents.factory (this module) at
        # import time, so a module-level import here would be circular —
        # same cycle enforce_policy()'s GuardedTool import already dodges.
        from hexgate.adapters.langchain.usage import HexgateUsageCallbackHandler

        self.model = model
        self.tools = list(tools)
        self.system_prompt = system_prompt
        self.middleware = tuple(middleware)
        self.response_format = response_format
        self.state_schema = state_schema
        self.context_schema = context_schema
        self.checkpointer = checkpointer
        self.store = store
        self.interrupt_before = interrupt_before
        self.interrupt_after = interrupt_after
        self.debug = debug
        self.name = name
        self.cache = cache
        self.workspace = workspace
        # Enforcement seam: the binding (enforcer + optional refresh source)
        # that enforce_policy attaches and refresh_policy swaps in place;
        # threaded through with_tools rebuilds. hexgate_client is separate —
        # enforce_policy(client=) attaches it for lazy cloud-side attenuation.
        self._binding: PolicyBinding | None = binding
        # Kill-switch gate; attached by load_hexgate_agent (platform path only —
        # no gate without a control plane). Threaded through with_tools rebuilds.
        self._ban_gate: BanGate | None = ban_gate
        # Admission gate; attached by enforce_policy alongside the binding (local,
        # no control plane needed). Threaded through with_tools rebuilds. Whether it
        # actually refuses is decided per run from the current policy.
        self._agent_gate: AgentGate | None = agent_gate
        # The usage handler and run_start follow ``hexgate_client`` (see its setter).
        # Lives as long as the runtime, so both run methods below owe its
        # per-run transcript state a reset on the way out.
        self._usage_handler = HexgateUsageCallbackHandler(
            agent_name=canonical_name(name)
        )
        self.hexgate_client = hexgate_client
        # The stamp is the one storage, so create_manifest reads it like any agent's.
        from hexgate.manifest.attributes import attach_attributes_schema

        attach_attributes_schema(self, attributes_schema)

    @property
    def hexgate_client(self) -> HexgateClient | None:
        return self._hexgate_client

    @hexgate_client.setter
    def hexgate_client(self, client: HexgateClient | None) -> None:
        self._hexgate_client = client
        self._usage_handler.api_key = platform_of(None, client)[0]

    @property
    def _canonical_name(self) -> str:
        return canonical_name(self.name)

    @property
    def subagents(self) -> "list[SubagentEdge]":
        """The agent's sub-agent edges — the enumerable view registration reads.

        Native reach is agent-as-tool only, so every edge is **derived** from the
        mounted ``SubagentTool``s (added to ``tools=`` via :meth:`as_tool`) and tracks
        the tool list through each ``with_tools`` rebuild.
        """
        from hexgate.adapters.langchain.tools import SubagentTool

        return [
            SubagentEdge(child=t.child, via="tool", as_name=t.name)
            for t in self.tools
            if isinstance(t, SubagentTool)
        ]

    def as_tool(
        self, *, name: str | None = None, description: str | None = None
    ) -> "BaseTool":
        """Return this agent as a policy-gated delegation **tool** for a parent.

        Drop the result into another agent's ``tools=`` (mirrors OpenAI's
        ``Agent.as_tool()``). When the parent runs it, the tool decides
        ``agent.tool:<this-agent>`` under the *parent's* policy, then runs this
        agent's own enforced ``ainvoke`` — the child governs itself, and the caller's
        role rides the ambient context in. Control **returns** to the parent with the
        answer (agent-as-tool, not a handoff).

        ``name`` overrides the LLM-facing tool name (default
        ``delegate_to_<agent>``, sanitized to a valid tool identifier); ``description``
        overrides the default one-liner.
        """
        from hexgate.adapters.langchain.tools import SubagentTool

        raw = self.name
        if not raw or not raw.strip():
            raise ValueError(
                "a sub-agent used as a tool must have a name (create_agent(name=...)) — "
                "the name is the agent.tool:<name> reach key the parent's policy grants."
            )
        # Canonicalize to the identity the reach key + gate use; sanitize only the
        # LLM-facing tool name to ^[A-Za-z0-9_-]+$ (e.g. "Billing Bot" ->
        # delegate_to_Billing_Bot) — the reach target keeps the canonical name.
        target = self._canonical_name
        default_name = f"delegate_to_{re.sub(r'[^A-Za-z0-9_-]', '_', target)}"
        # A `name` override is used verbatim (unlike the auto-sanitized default), so
        # validate it against the provider tool-name charset here — else the parent's
        # model bind / first tool call fails at runtime with an opaque provider error.
        if name is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
            raise ValueError(
                f"as_tool(name={name!r}) is not a valid tool name — it must match "
                r"^[A-Za-z0-9_-]{1,64}$ (the provider's tool-name charset)."
            )
        return SubagentTool(
            name=name or default_name,
            description=description
            or (
                f"Delegate a task to the {target} sub-agent and return its answer. "
                "Use when the request needs that specialist."
            ),
            child=self,
            target_name=target,
        )

    def _with_usage_callback(self, config: dict[str, Any]) -> dict[str, Any]:
        """Append the usage callback handler to ``config['callbacks']``."""
        merged = dict(config)
        callbacks = list(merged.get("callbacks") or [])
        if self._usage_handler not in callbacks:
            callbacks.append(self._usage_handler)
        merged["callbacks"] = callbacks
        return merged

    async def ainvoke(
        self, payload: dict[str, Any], config: dict[str, Any]
    ) -> dict[str, Any]:
        """Delegate invocation to the underlying graph.

        Refreshes the attached policy source and fetches bans concurrently
        before delegating — see :func:`_refresh_policy_safely` — then checks
        admission against the refreshed policy. The refresh seam lives here (not
        only in :func:`invoke_agent`) so a direct caller of
        ``agent.ainvoke(...)`` gets hot-reload too, instead of silently
        running with stale policy.
        """
        await aprepare_run(
            _refresh_policy_safely(self),
            self._ban_gate,
            get_current_context(),
            binding=self._binding,
        )
        await self._check_admission()
        with run_scope(
            self._canonical_name, api_key=platform_of(None, self.hexgate_client)[0]
        ):
            turn_key = self._usage_handler.turn_key()
            try:
                return await self._graph.ainvoke(
                    payload, config=self._with_usage_callback(config)
                )
            finally:
                self._usage_handler.end_run(turn_key)

    async def astream_events(
        self,
        payload: dict[str, Any],
        config: dict[str, Any],
        *,
        version: str,
    ) -> AsyncIterator[LangChainStreamEvent]:
        """Delegate event streaming to the underlying graph.

        Refreshes the attached policy source before delegating, same as
        :meth:`ainvoke`. Wrapping both methods means hot-reload fires
        regardless of which entry point a caller picks.
        """
        await aprepare_run(
            _refresh_policy_safely(self),
            self._ban_gate,
            get_current_context(),
            binding=self._binding,
        )
        await self._check_admission()
        with run_scope(
            self._canonical_name, api_key=platform_of(None, self.hexgate_client)[0]
        ):
            # Captured on the way in because this is a generator, whose
            # ``finally`` an early break runs in a different Context — see
            # ``HexgateUsageCallbackHandler.end_run``.
            turn_key = self._usage_handler.turn_key()
            try:
                async for event in self._graph.astream_events(
                    payload, config=self._with_usage_callback(config), version=version
                ):
                    yield event
            finally:
                self._usage_handler.end_run(turn_key)

    async def _check_admission(self) -> None:
        """Refuse a caller not admitted by policy before the graph runs, if an
        admission gate is attached. The gate reads the active
        :class:`HexgateContext` scope for the caller's role; a policy with no
        admission block makes this a no-op."""
        if self._agent_gate is None:
            return
        await self._agent_gate.check_admission_async()

    def with_tools(self, tools: Sequence[ToolSpec]) -> Self:
        """Rebuild the runtime with a new tool list."""
        # Enforce the sub-agent delegation-tool guards on every construction path, not
        # just create_agent — a colliding SubagentTool added through with_tools (the
        # lower-level API, also used by enforce_policy) would otherwise slip through.
        # A no-op for an already-validated tool list (enforce_policy re-wraps the same
        # tools), so the cost is a cheap scan.
        _check_subagent_tool_collisions(tools)
        graph = _build_langchain_agent(
            model=self.model,
            tools=tools,
            system_prompt=self.system_prompt,
            middleware=self.middleware,
            response_format=self.response_format,
            state_schema=self.state_schema,
            context_schema=self.context_schema,
            checkpointer=self.checkpointer,
            store=self.store,
            interrupt_before=self.interrupt_before,
            interrupt_after=self.interrupt_after,
            debug=self.debug,
            name=self.name,
            cache=self.cache,
        )
        from hexgate.manifest.attributes import read_attributes_schema

        # Thread the binding + client through the rebuild so refresh and
        # lazy user attenuation keep working after with_tools.
        rebuilt = type(self)(
            graph=graph,
            model=self.model,
            tools=tools,
            system_prompt=self.system_prompt,
            middleware=self.middleware,
            response_format=self.response_format,
            state_schema=self.state_schema,
            context_schema=self.context_schema,
            checkpointer=self.checkpointer,
            store=self.store,
            interrupt_before=self.interrupt_before,
            interrupt_after=self.interrupt_after,
            debug=self.debug,
            name=self.name,
            cache=self.cache,
            workspace=self.workspace,
            binding=self._binding,
            hexgate_client=self.hexgate_client,
            ban_gate=self._ban_gate,
            agent_gate=self._agent_gate,
            attributes_schema=read_attributes_schema(self),
        )
        # create_agent stamps only the object it returns, so carry the guard stamp
        # across every rebuild (with_tools underlies enforce_policy/refresh) — otherwise
        # create_manifest(rebuilt) would publish guards=None while the guards still run.
        # read_guards(self) is None when unstamped, so attach_guards no-ops there.
        from hexgate.guards.attach import attach_guards, read_guards

        return attach_guards(rebuilt, read_guards(self))

    def enforce_policy(
        self,
        policy: object,
        *,
        approval_handler: ApprovalHandler | None = None,
        source: PolicySource | None = None,
        decision_observer: "DecisionObserver | None" = None,
        guards: "Sequence[Guard] | None" = None,
        guard_observer: "GuardObserver | None" = None,
        client: HexgateClient | None = None,
    ) -> Self:
        """Return a new agent with its policy enforced.

        ``policy`` may be a YAML path, a ``policies/`` directory,
        :class:`AgentPolicy`, :class:`PolicySet`, a
        :class:`~hexgate.security.PolicyBundle` (the WASM enforcement
        path), or ``None`` (no-op). Role resolves at call time from the
        active :class:`HexgateContext`. ``approval_handler`` (callable or ``bool``)
        resolves NEEDS_APPROVAL inline; ``None`` renders structured errors.

        ``source`` is the refresh source the returned agent's binding
        carries — pass one for hot reload (see :func:`_bind_policy` /
        ``load_hexgate_agent``); the default ``None`` freezes ``policy``
        so a later :meth:`refresh_policy` can't swap it back out.

        ``decision_observer`` (callable) receives every :class:`Decision`
        after it's built — ``hexgate chat`` uses it to render denies /
        approvals inline; default ``None`` is silent.

        ``client`` is the platform the agent's enforcer and events talk to. It is
        attached as ``hexgate_client`` and defaults to the current one; without
        either, env.

        ``guards`` is a flat list of guards authored with ``@before_tool`` /
        ``@after_tool``; they run around each guarded tool call (before-guards
        observe, rewrite args, or halt before ``decide``; after-guards observe
        or halt). The list is split into pre/post internally, order preserved
        within each. Guards ride the same ``GuardedTool`` the enforcer does, so
        they survive hot reload with the tools. ``guard_observer`` receives a
        provenance :class:`~hexgate.guards.types.GuardEvent` when a guard acts.
        Default ``None`` runs no guards.

        The ``(policy, source)`` matrix:

          * ``(engine, source)`` → enforce + attach the refresh source.
          * ``(engine, None)``   → enforce, frozen (no refresh).
          * ``(None,   None)``   → no-op; returns an unguarded rebuild.
          * ``(None,   source)`` → **rejected** (``ValueError``): a refresh
            source with nothing to enforce is a caller mistake (likely a
            forgotten ``policy``), and would otherwise leave the agent
            silently unguarded.
        """
        from langchain_core.tools import BaseTool

        from hexgate.adapters.langchain.tools import GuardedTool, SubagentTool
        from hexgate.guards.attach import attach_guards, resolve_guards
        from hexgate.guards.types import build_pipeline
        from hexgate.security.binding import PolicyBinding
        from hexgate.security.bundle import PolicyBundle
        from hexgate.security.enforcer import build_enforcer
        from hexgate.security.policy_set import PolicySet, load_policy_set

        # Guards fall back to the stamp the agent already carries (attach_guards /
        # create_agent), so re-enforcing without restating guards keeps running them —
        # and the result is stamped with exactly what runs, so create_manifest declares
        # the same set (the manifest and the runtime must agree).
        resolved_guards = resolve_guards(self, guards)
        pipeline = build_pipeline(resolved_guards, observer=guard_observer)
        platform = client if client is not None else self.hexgate_client

        enforcer: PolicyEnforcer | None
        if policy is None:
            if source is not None:
                raise ValueError(
                    "enforce_policy(None, source=...) passes a refresh source "
                    "with no policy to enforce — the agent would be left "
                    "unguarded. Pass a policy, or drop the source."
                )
            if pipeline is None or pipeline.is_empty:
                # Nothing to enforce and no guards to run (an observer-only
                # pipeline can't fire without guards): return unguarded. Clear any
                # admission gate a prior enforce_policy attached, or with_tools
                # would carry it forward and the "unguarded" agent would still
                # refuse admission.
                unguarded = self.with_tools(list(self.tools))
                unguarded._agent_gate = None
                unguarded.hexgate_client = platform
                # resolved_guards is empty here (the pipeline is empty), so with_tools's
                # carried stamp already matches "no guards" in the common case.
                return unguarded
            enforcer = None  # guards-only gating, no policy engine
        else:
            if isinstance(policy, (PolicyBundle, PolicySet)):
                engine = policy
            else:
                engine = load_policy_set(policy)
            enforcer = build_enforcer(
                engine,
                agent_name=self._canonical_name,
                client=platform,
                decision_observer=decision_observer,
            )

        # Fail-fast closed-world check of the policy's guard stance (R-GUARD-007): a
        # policy naming an undeclared or ambiguous guard stops cold at construction.
        # The enable/disable stance itself is applied per call in the guard runner, so
        # one shared pipeline is installed on every tool. `engine` exists whenever
        # `enforcer` does. Check `resolved_guards` — the list actually installed (the
        # stamp when this call omits `guards=`) — not the raw argument, or re-enforcing
        # a stamped agent without restating its guards would wrongly stop cold.
        if enforcer is not None:
            from hexgate.guards.stance import validate_guard_policy

            validate_guard_policy(
                engine, resolved_guards, agent_name=self._canonical_name
            )

        # One wrap loop for both paths, so the guards-only path can't drift from
        # the policy path (e.g. silently dropping approval_handler): a
        # GuardedTool with enforcer=None gates via guards alone and still honors
        # a guard Halt(NEEDS_APPROVAL).
        wrapped: list[ToolSpec] = []
        for tool_spec in self.tools:
            if isinstance(tool_spec, SubagentTool):
                # A SubagentTool decides its own delegation in _arun (reach key when
                # the policy declares agent-as-tool reach, else the plain tool name),
                # so it isn't wrapped in GuardedTool — but it needs the SAME enforcer
                # the binding holds (so a refresh reaches it) plus the guard pipeline
                # and approval handler. Fall through like GuardedTool.wrap: keep the
                # tool's existing pipeline/approval_handler unless this call supplies
                # new ones, so a re-enforce that omits guards doesn't wipe them.
                wrapped.append(
                    tool_spec.model_copy(
                        update={
                            "enforcer": enforcer,
                            "approval_handler": (
                                approval_handler
                                if approval_handler is not None
                                else tool_spec.approval_handler
                            ),
                            "pipeline": (
                                pipeline if pipeline is not None else tool_spec.pipeline
                            ),
                        }
                    )
                )
            elif isinstance(tool_spec, BaseTool):
                wrapped.append(
                    GuardedTool.wrap(
                        tool_spec,
                        enforcer=enforcer,
                        approval_handler=approval_handler,
                        pipeline=pipeline,
                    )
                )
            else:
                wrapped.append(tool_spec)
        rebuilt = self.with_tools(wrapped)
        if enforcer is not None:
            from hexgate.security.agent_gate import (
                resolve_agent_gate,
                warn_if_reach_unenforced,
            )

            # The binding pairs the enforcer the tools just closed over with the
            # refresh source, so refresh_policy() can swap the policy in place.
            rebuilt._binding = PolicyBinding(enforcer, source)
            # The admission gate shares that same enforcer, so a refresh that
            # swaps the policy is reflected on the next run entry too.
            rebuilt._agent_gate = resolve_agent_gate(
                enforcer, approval_handler=approval_handler
            )
            # Reach: agent-as-tool reach is enforced for each mounted `child.as_tool()`
            # (its SubagentTool gates agent.tool:<child>). Warn — naming the via — only
            # about what those edges don't cover: declared handoff reach (no native seam)
            # or an un-mounted tool target. Only decidable when the policy is a readable
            # PolicySet (a local policy). For an opaque signed bundle (the platform path)
            # `_uncovered_reach` returns None: we can't enumerate its per-role reach keys,
            # but native DOES enforce agent-as-tool reach (SubagentTool reads
            # declares_tool_reach from the bundle), so we stay silent rather than emit the
            # generic "reach unenforced" message — which would falsely claim the tool seam
            # is unchecked on the very path the deployed product takes.
            uncovered = _uncovered_reach(self.subagents, enforcer.policy)
            if uncovered is not None and (uncovered[0] or uncovered[1]):
                warn_if_reach_unenforced(
                    enforcer.policy,
                    framework="native",
                    agent_name=self._canonical_name,
                    handoff_targets=uncovered[0],
                    tool_targets=uncovered[1],
                )
        else:
            # Guards-only path: no enforcer, so no admission. Clear any gate a
            # prior enforce_policy left, which with_tools would otherwise carry.
            rebuilt._agent_gate = None
        rebuilt.hexgate_client = platform
        # Stamp the result with exactly the guards its pipeline runs, so
        # create_manifest declares the same set (a no-op when resolved_guards is empty).
        return attach_guards(rebuilt, resolved_guards)

    def refresh_policy(self) -> None:
        """Pull the current policy from the attached source and swap it in.

        Runs at the top of every agent run (:meth:`ainvoke` /
        :meth:`astream_events`). Delegates to the binding (ETag/304,
        identity check, fail-soft); no-op without one.
        """
        if self._binding is not None:
            self._binding.refresh()


AgentGraph: TypeAlias = HexgateAgent


def _tool_name(tool: ToolSpec) -> str | None:
    """Best-effort LLM-facing name of a tool spec — for collision detection.

    Covers a ``BaseTool``, a plain callable (LangChain names it by ``__name__``),
    and a ``{"name": ...}`` dict tool def; ``None`` when a name can't be read.
    """
    if isinstance(tool, BaseTool):
        return tool.name
    if isinstance(tool, dict):
        name = tool.get("name")
        if not isinstance(name, str):
            # OpenAI/function-style def: {"type": "function", "function": {"name": ...}}.
            fn = tool.get("function")
            name = fn.get("name") if isinstance(fn, dict) else None
        return name if isinstance(name, str) else None
    return getattr(tool, "name", None) or getattr(tool, "__name__", None)


def _uncovered_reach(
    subagents: "Sequence[SubagentEdge]", engine: object
) -> "tuple[list[str], list[str]] | None":
    """Split the policy's declared reach into what the mounted edges *don't* enforce.

    Returns ``(handoff_targets, unmounted_tool_targets)`` — the target names of
    declared ``agent.handoff:*`` keys (no seam on native) and declared
    ``agent.tool:*`` keys with no mounted ``child.as_tool()`` edge. Both empty ⇒ fully
    covered ⇒ no warning. Returns ``None`` for an opaque WASM bundle (its keys aren't
    readable), so the caller falls back to the generic conservative warning.

    A target whose tool reach is *both* mounted and granted is reported under neither
    via: ``via`` defaults to ``["tool", "handoff"]``, so the idiomatic ``{mode: allow}``
    grant declares both keys — warning about its handoff bit when the author correctly
    wired (and granted) agent-as-tool would be noise on the common path. A handoff-*only*
    grant on a tool-mounted child still warns, though: its tool edge is closed-world
    denied and its handoff has no seam, so the config is genuinely broken.
    """
    from hexgate.security.models import (
        agent_target_key,
        is_agent_reach_key,
        is_agent_via_key,
    )
    from hexgate.security.naming import canonical_agent_name
    from hexgate.security.policy_set import PolicySet

    if not isinstance(engine, PolicySet):
        return None
    # Canonicalize the child name the same way the reach gate and enumerate_subagents
    # do (canonical_agent_name), so a non-canonical name (e.g. "Billing Bot") still
    # matches its mounted edge and a name-less child degrades to 'default', not a raise.
    mounted = {
        agent_target_key("tool", canonical_agent_name(edge.child))
        for edge in subagents
        if edge.via == "tool"
    }
    declared = {
        key
        for role in engine.roles
        for key in engine.policy_for(role).effective_tools
        if is_agent_reach_key(key)
    }
    # Targets genuinely covered by an enforced tool edge (mounted AND tool reach granted).
    # Their default-via handoff bit is a permissive-default artifact, not an unenforced edge.
    covered = mounted & declared
    handoff = sorted(
        target
        for key in declared
        if is_agent_via_key(key, "handoff")
        and agent_target_key("tool", (target := key.split(":", 1)[1])) not in covered
    )
    tool = sorted(
        key.split(":", 1)[1]
        for key in declared
        if is_agent_via_key(key, "tool") and key not in mounted
    )
    return handoff, tool


def _check_subagent_tool_collisions(tools: "Sequence[ToolSpec]") -> None:
    """Fail loud on sub-agent delegation-tool collisions in a ``tools=`` list.

    Two guards: a ``SubagentTool``'s LLM-facing name must not clash with another
    tool (ambiguous routing), and two ``SubagentTool``s must not target the same
    agent (they'd collapse onto one ``agent.tool:<name>`` reach key).
    """
    from hexgate.adapters.langchain.tools import SubagentTool

    other_names = {
        n for t in tools if not isinstance(t, SubagentTool) and (n := _tool_name(t))
    }
    seen_names: set[str] = set()
    seen_targets: set[str] = set()
    for t in tools:
        if not isinstance(t, SubagentTool):
            continue
        if t.name in other_names or t.name in seen_names:
            raise ValueError(
                f"sub-agent delegation tool {t.name!r} collides with another tool — "
                "give the child a distinct name via child.as_tool(name=...)."
            )
        if t.target_name in seen_targets:
            raise ValueError(
                f"two sub-agent tools target the agent {t.target_name!r} — they "
                "collapse onto one agent.tool: reach key; give each a distinct name."
            )
        seen_names.add(t.name)
        seen_targets.add(t.target_name)


def enforce_policy(
    agent: AgentGraph,
    policy: object,
    *,
    approval_handler: ApprovalHandler | None = None,
    source: PolicySource | None = None,
    decision_observer: "DecisionObserver | None" = None,
    guards: "Sequence[Guard] | None" = None,
    guard_observer: "GuardObserver | None" = None,
    client: HexgateClient | None = None,
) -> AgentGraph:
    """Functional alias for :meth:`HexgateAgent.enforce_policy`."""
    return agent.enforce_policy(
        policy,
        approval_handler=approval_handler,
        source=source,
        decision_observer=decision_observer,
        guards=guards,
        guard_observer=guard_observer,
        client=client,
    )


@observe(name="create_hexgate_agent")
def create_agent(
    model: str | BaseChatModel,
    tools: Sequence[ToolSpec],
    system_prompt: str | Path | SystemMessage | None = DEFAULT_SYSTEM_PROMPT,
    *,
    session_id: str | None = None,
    user_id: str | None = None,
    tags: list[str] | None = None,
    middleware: Sequence[AgentMiddleware[Any, Any]] = (),
    response_format: ResponseFormat[Any] | type[Any] | dict[str, Any] | None = None,
    state_schema: type[Any] | None = None,
    context_schema: type[Any] | None = None,
    checkpointer: BaseCheckpointSaver | None = None,
    store: BaseStore | None = None,
    interrupt_before: list[str] | None = None,
    interrupt_after: list[str] | None = None,
    debug: bool = False,
    name: str | None = None,
    cache: BaseCache[Any] | None = None,
    workspace: Workspace | None = None,
    bind_policy: bool | None = None,
    approval_handler: ApprovalHandler | None = None,
    guards: "Sequence[Guard] | None" = None,
    guard_observer: "GuardObserver | None" = None,
    attributes_schema: "AttributesSchemaSource | None" = None,
) -> tuple[AgentGraph, CallbackHandler]:
    """Create a hexgate agent as a thin wrapper over LangChain.

    ``bind_policy``: ``True`` always binds (raises without a name); ``False``
    never binds; ``None`` (auto) binds only on an explicit governance signal —
    ``HEXGATE_LOCAL_POLICY`` set, or ``HEXGATE_API_KEY`` **plus**
    ``HEXGATE_BIND_AGENTS=1`` (the platform path is opt-in, so a key present
    for another agent can't surprise-404 an unregistered prototype at
    construction). Binding gates the tools and attaches a refresh source, like
    ``load_hexgate_agent``. ``approval_handler`` applies on that path.

    ``guards`` is a flat list of guards authored with ``@before_tool`` /
    ``@after_tool`` (see :meth:`HexgateAgent.enforce_policy`). They wrap each
    tool whether or not a policy binds — with the resolved policy when it does,
    guards-only when it does not. ``guard_observer`` receives a provenance
    ``GuardEvent`` when a guard acts.

    ``attributes_schema`` declares the caller attributes (``ctx.*`` keys) this
    agent is sent, as a Pydantic model or a ``dict[str, type]``, so its manifest
    carries them. It has no runtime effect and is unrelated to ``context_schema``
    (LangGraph's runtime context). See ``docs/sdk/index.mdx#declaring-caller-attributes``.

    **Sub-agents (agent-as-tool):** put ``child.as_tool()`` in ``tools=[...]``. The
    child runs and control *returns* to the caller; the delegation tool decides
    ``agent.tool:<child>`` under this agent's policy, then runs the child's own
    enforced ``ainvoke`` (the child governs itself, the caller's role rides in). This
    is the only native reach mode — handoff (control transfer) needs a seam LangChain
    doesn't expose; it exists only on OpenAI/Google agents, authored with their SDKs.
    """
    # Validate at the public boundary, before the (relatively expensive) graph
    # build, so the error lands at the call site rather than deep in dispatch.
    if bind_policy is True and not name:
        raise ValueError(
            "create_agent(bind_policy=True) requires name=... — the agent "
            "name is the policy lookup key on the platform."
        )
    from hexgate.manifest.attributes import normalize_attributes_schema

    # Normalized here, not only when HexgateAgent stamps it, so a bad type
    # raises before the graph build.
    schema = (
        normalize_attributes_schema(attributes_schema)
        if attributes_schema is not None
        else None
    )
    resolved_system_prompt = (
        system_prompt
        if isinstance(system_prompt, SystemMessage)
        else load_system_prompt(system_prompt)
    )
    # Agent-as-tool sub-agents ride in ``tools`` as SubagentTools (built by
    # child.as_tool()); validate they don't collide before the graph build.
    _check_subagent_tool_collisions(tools)
    # Defensive copy so the graph and the agent don't share the caller's list.
    tool_specs: list[ToolSpec] = list(tools)
    graph = _build_langchain_agent(
        model=model,
        tools=tool_specs,
        system_prompt=resolved_system_prompt,
        middleware=middleware,
        response_format=response_format,
        state_schema=state_schema,
        context_schema=context_schema,
        checkpointer=checkpointer,
        store=store,
        interrupt_before=interrupt_before,
        interrupt_after=interrupt_after,
        debug=debug,
        name=name,
        cache=cache,
    )
    agent = HexgateAgent(
        graph=graph,
        model=model,
        tools=tool_specs,
        system_prompt=resolved_system_prompt,
        middleware=middleware,
        response_format=response_format,
        state_schema=state_schema,
        context_schema=context_schema,
        checkpointer=checkpointer,
        store=store,
        interrupt_before=interrupt_before,
        interrupt_after=interrupt_after,
        debug=debug,
        name=name,
        cache=cache,
        workspace=workspace,
        attributes_schema=schema,
    )
    if _should_bind_policy(bind_policy, name):
        agent = _bind_policy(  # type: ignore[arg-type]
            agent, name, approval_handler, guards=guards, guard_observer=guard_observer
        )
    elif guards:
        # No policy binding, but guards still wrap each tool (guards-only).
        agent = agent.enforce_policy(
            None,
            guards=guards,
            guard_observer=guard_observer,
            approval_handler=approval_handler,
        )

    # Stamp the guard list onto the returned agent so it travels with the object
    # to registration — the CLI (`hexgate register` / `hexgate serve`) only holds
    # the loaded agent, never the original list. Guards still run via the pipeline
    # enforce_policy built above; this is purely so create_manifest can declare them.
    from hexgate.guards.attach import attach_guards

    attach_guards(agent, guards)
    handler = get_langfuse_handler(
        session_id=session_id,
        user_id=user_id,
        tags=tags or ["hexgate", str(model)],
    )
    return agent, handler


def _should_bind_policy(bind_policy: bool | None, name: str | None) -> bool:
    """Decide whether :func:`create_agent` binds policy at creation.

    ``True`` always binds; ``False`` never binds. ``None`` (auto) binds only on
    an *explicit* governance signal — never on the mere presence of
    ``HEXGATE_API_KEY``:

      * ``HEXGATE_LOCAL_POLICY`` set → bind. A deliberate local override with
        no platform round-trip, so it can't surprise-404 at construction.
      * ``HEXGATE_API_KEY`` set **and** ``HEXGATE_BIND_AGENTS`` truthy → bind. The
        platform path is opt-in: a key present for some *other* agent must not
        silently turn an unregistered ``create_agent(name=...)`` into a
        construction-time 404. Set ``HEXGATE_BIND_AGENTS=1`` to opt in, or pass
        ``bind_policy=True`` explicitly.

    ``HEXGATE_LOCAL_MODE`` (a truthy value) shorts the auto path to ``False``
    regardless of the other env signals — same one-way kill switch the audit
    sender respects. The explicit ``bind_policy=True`` form is left alone so a
    deliberate caller can still override local mode if they really mean it.

    ``bind_policy=True`` requires a ``name``; that argument check is enforced at
    the :func:`create_agent` boundary, not here (this stays a pure predicate).
    """
    if bind_policy is False:
        return False
    if bind_policy is True:
        return True
    if not name:
        return False
    # Local-mode kill switch: when the bootstrap (or any other caller) has
    # opted into local mode, the auto-detect must not surprise-bind to the
    # platform — that would defeat the whole point of the gate. ``bind_policy=True``
    # is honored above so a deliberate caller can still opt in.
    from hexgate.tracing._senders import _local_mode_active

    if _local_mode_active():
        return False
    if os.environ.get("HEXGATE_LOCAL_POLICY"):
        return True
    from hexgate.security.source import _truthy

    return bool(resolve_api_key()) and _truthy(os.environ.get("HEXGATE_BIND_AGENTS"))


def _bind_policy(
    agent: HexgateAgent,
    name: str,
    approval_handler: ApprovalHandler | None,
    *,
    guards: "Sequence[Guard] | None" = None,
    guard_observer: "GuardObserver | None" = None,
) -> HexgateAgent:
    """Resolve the policy for ``name`` and enforce it on ``agent``.

    Mirrors ``load_hexgate_agent``: resolve → enforce → attach the
    refresh source. Fail-loud — an unregistered agent (platform 404)
    raises; register it first with ``hexgate register``. ``guards`` ride the
    same enforcement so guards wrap the tools alongside the policy.
    """
    from hexgate.security.binding import resolve_policy

    client = None
    if resolve_api_key():
        from hexgate.cloud.client import HexgateClient, HexgateConfig

        client = HexgateClient(HexgateConfig.from_env())

    resolved = resolve_policy(name, client=client)
    enforced = agent.enforce_policy(
        resolved.engine,
        approval_handler=approval_handler,
        source=resolved.source,
        guards=guards,
        guard_observer=guard_observer,
        client=client,
    )
    return enforced


_logger = logging.getLogger("hexgate.agents.factory")


async def _refresh_policy_safely(agent: HexgateAgent) -> None:
    """Pull the latest policy from the agent's attached source, off the loop.

    Called by :meth:`HexgateAgent.ainvoke` / :meth:`astream_events` at the
    top of every async invocation, so policy changes land at the next run
    regardless of which entry point a caller picks (the high-level
    :func:`invoke_agent` / :func:`stream_agent_raw` wrappers go through
    those methods too, so they get refresh for free).

    No-op when no source is attached (programmatic construction).

    Actual refresh failures (fetch / verification) are handled in
    :meth:`PolicyBinding.refresh`, which keeps the previous policy and warns
    on the ``hexgate.security.binding`` logger. The ``except`` below is only
    a backstop for unexpected scheduling errors (e.g. ``to_thread``).
    """
    try:
        await asyncio.to_thread(agent.refresh_policy)
    except Exception as exc:  # noqa: BLE001 — refresh must never crash the run
        _logger.warning(
            "unexpected error scheduling policy refresh: %s — keeping "
            "previously loaded policy",
            exc,
        )


@observe(name="invoke_hexgate_agent")
async def invoke_agent(
    agent: AgentGraph,
    handler: CallbackHandler,
    input: AgentInput,
    *,
    tool_use_context: ToolUseContext | None = None,
) -> dict[str, Any]:
    """Invoke the agent for one normalized input payload.

    Policy refresh is handled by :meth:`HexgateAgent.ainvoke` itself,
    so direct callers of that method see the same hot-reload behaviour
    as callers of this wrapper. No double-refresh.
    """
    token = set_current_tool_use_context(
        _resolve_tool_use_context(agent, tool_use_context)
    )
    try:
        return await agent.ainvoke(
            normalize_input(input),
            config=get_langfuse_runnable_config(handler),
        )
    finally:
        reset_current_tool_use_context(token)


async def stream_agent_raw(
    agent: AgentGraph,
    handler: CallbackHandler,
    input: AgentInput,
    *,
    tool_use_context: ToolUseContext | None = None,
) -> AsyncIterator[LangChainStreamEvent]:
    """Stream raw LangChain events from the agent runtime.

    Policy refresh is handled by :meth:`HexgateAgent.astream_events`
    itself — see :func:`invoke_agent` for the matching rationale.
    """
    config = get_langfuse_runnable_config(handler)
    config["run_id"] = new_root_run_id()
    token = set_current_tool_use_context(
        _resolve_tool_use_context(agent, tool_use_context)
    )
    try:
        async for event in agent.astream_events(
            normalize_input(input),
            config=config,
            version="v2",
        ):
            yield event
    finally:
        reset_current_tool_use_context(token)


@observe(name="stream_hexgate_agent")
async def stream_agent(
    agent: AgentGraph,
    handler: CallbackHandler,
    input: AgentInput,
    *,
    tool_use_context: ToolUseContext | None = None,
) -> AsyncIterator[StreamEvent]:
    """Stream normalized runtime events from the agent."""
    raw_events = (
        stream_agent_raw(agent, handler, input)
        if tool_use_context is None
        else stream_agent_raw(agent, handler, input, tool_use_context=tool_use_context)
    )
    async for event in normalize_langchain_events(
        raw_events,
        query=extract_input_text(input),
    ):
        yield event
