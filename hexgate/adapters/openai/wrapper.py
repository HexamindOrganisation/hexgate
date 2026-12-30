"""OpenAI Agents adapter: resolve the platform policy and return a clone
of the agent whose tools are policy-gated. HexgateContext-agnostic at wrap time —
role resolution happens inside the enforcer via the :class:`HexgateContext`
contextvar.

Policy is resolved from the platform (register-on-404); the lifecycle —
binding cache + per-run refresh — lives in the runner, since the OpenAI
``Runner`` receives the agent per call.
"""

from __future__ import annotations

import copy
import dataclasses
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from agents import Agent

from hexgate.adapters.openai.tools import wrap_tools
from hexgate.approvals import ApprovalHandler
from hexgate.guards.types import build_pipeline
from hexgate.security.enforcer import PolicyEnforcer

if TYPE_CHECKING:
    from agents.run_context import RunContextWrapper
    from agents.tool import Tool

    from hexgate.guards.types import Guard, GuardObserver, ToolPipeline


def _gated_class(
    agent: Agent[Any],
    enforcer: PolicyEnforcer,
    *,
    approval_handler: ApprovalHandler | None,
    pipeline: ToolPipeline | None,
) -> type[Agent[Any]]:
    """A subclass of the agent's class whose MCP tools are policy-gated.

    The SDK builds the tools of ``mcp_servers`` afresh on every turn, in
    ``get_mcp_tools`` (every path reaches them there: the turn, a resume after an
    approval, RunState), long after ``tools=`` was wrapped (#606). They are plain
    ``FunctionTool``s, so the same :func:`wrap_tools` gates them, under the name
    the model calls. A subclass rather than an attribute: the SDK clones agents
    with ``dataclasses.replace``, which keeps the class and drops anything set on
    the instance; the gate's enforcer, pipeline and handler live in this class.
    """
    # Wrapping an already gated agent gates from its own class, not twice.
    base: type[Agent[Any]] = getattr(type(agent), "_hexgate_ungated", type(agent))

    async def get_mcp_tools(
        self: Agent[Any], run_context: RunContextWrapper[Any]
    ) -> list[Tool]:
        tools = await base.get_mcp_tools(self, run_context)
        return list(
            wrap_tools(
                tools, enforcer, approval_handler=approval_handler, pipeline=pipeline
            )
        )

    return type(
        f"Gated{base.__name__}",
        (base,),
        {
            "get_mcp_tools": get_mcp_tools,
            "_hexgate_ungated": base,
            "__module__": base.__module__,
        },
    )


def wrap_openai_agent(
    agent: Agent,
    *,
    enforcer: PolicyEnforcer,
    approval_handler: ApprovalHandler | None = None,
    guards: Sequence[Guard] | None = None,
    guard_observer: GuardObserver | None = None,
) -> Agent:
    """Return a clone of ``agent`` whose tools are gated by ``enforcer``: those of
    ``tools=``, and those its ``mcp_servers`` serve on each turn.

    Mechanics only — resolution/refresh live with the caller. Caller
    must open a :class:`HexgateContext` scope around the run. ``approval_handler``
    (async ``fn(decision) -> bool`` or ``bool`` shorthand) fires when a
    tool call carries a ``NEEDS_APPROVAL`` outcome; a truthy return runs
    the tool, falsy surfaces the ``[approval_required]`` marker. ``guards`` is the
    flat ``@before_tool`` / ``@after_tool`` guard list run around each tool call
    (the same argument the other adapters take); ``guard_observer`` receives the
    provenance ``GuardEvent``s.
    """
    # The closed-world check of the policy's guard stance is NOT run here: this
    # wrapper is called on every run (after a per-run refresh), and R-GUARD-007
    # requires a refresh that swaps in a policy naming an unknown guard to degrade
    # to a no-op, not crash the running agent. The runner validates once, when the
    # binding is first resolved (see ``HexgateRunner._binding_for``) — that is the
    # supported entry point. A caller that drives this mechanics-only wrapper itself
    # (outside HexgateRunner) owns that fail-fast, exactly as it owns resolution and
    # refresh. The enable/disable stance is applied per call in the guard runner, so
    # one shared pipeline is installed on every tool.
    pipeline = build_pipeline(guards, observer=guard_observer)
    guarded_tools = wrap_tools(
        agent.tools, enforcer, approval_handler=approval_handler, pipeline=pipeline
    )
    # replace() builds from the instance's class: switch a shallow copy's class
    # first, so the clone is the gated subclass and the caller's agent is untouched.
    shell = copy.copy(agent)
    shell.__class__ = _gated_class(
        agent, enforcer, approval_handler=approval_handler, pipeline=pipeline
    )
    return dataclasses.replace(shell, tools=guarded_tools)
