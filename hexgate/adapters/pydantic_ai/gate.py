"""The pydantic_ai policy gate: one check on every tool call of a run.

Gating each ``Tool``'s function only covers the agent's own function toolset.
A tool can also reach a run through ``toolsets=`` (a ``FunctionToolset``, an
MCP server…), ``@agent.toolset``, a capability's toolset, ``toolsets=`` passed
to the run itself, or ``agent.override(...)``; all of them used to run
whatever the policy said (#466).

pydantic_ai calls every capability's ``wrap_tool_execute`` around the
execution of every tool that is not an output tool, whichever toolset it came
from, with the name the model called (a prefix included). The gate is that
hook: :class:`PolicyGateCapability`. :class:`GatedAgent` adds it to every run,
and every entry point (``run``, ``run_sync``, ``run_stream``, ``to_a2a``,
``to_ag_ui``…) goes through ``iter``.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

from pydantic_ai import RunContext
from pydantic_ai.agent import AbstractAgent, AgentRun, WrapperAgent
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import ToolDefinition

from hexgate.adapters.pydantic_ai.tools import _raise_model_retry
from hexgate.approvals import ApprovalHandler
from hexgate.guards.runner import run_guarded_async
from hexgate.guards.types import ToolPipeline
from hexgate.security.enforcer import PolicyEnforcer


class PolicyGateCapability(AbstractCapability[Any]):
    """Checks the policy, and runs the guards, around every tool execution.

    The same sequence as a gated ``Tool`` (:func:`~hexgate.adapters.pydantic_ai.tools.wrap_tool`):
    the shared :func:`run_guarded_async`, a block raised as ``ModelRetry``. The
    tool runs only through ``handler``, with the arguments the guards and the
    policy saw.
    """

    def __init__(
        self,
        enforcer: PolicyEnforcer,
        *,
        approval_handler: ApprovalHandler | None = None,
        pipeline: ToolPipeline | None = None,
    ) -> None:
        self._enforcer = enforcer
        self._approval_handler = approval_handler
        self._pipeline = pipeline

    async def wrap_tool_execute(
        self,
        ctx: RunContext[Any],
        *,
        call: ToolCallPart,
        tool_def: ToolDefinition,
        args: dict[str, Any],
        handler: Callable[[dict[str, Any]], Awaitable[Any]],
    ) -> Any:
        return await run_guarded_async(
            call.tool_name,
            args or {},
            enforcer=self._enforcer,
            pipeline=self._pipeline,
            approval_handler=self._approval_handler,
            invoke=handler,
            render_error=_raise_model_retry,
        )


class GatedAgent(WrapperAgent[Any, Any]):
    """An agent whose every run carries a :class:`PolicyGateCapability`.

    Added last among the run's capabilities, so it is the innermost: the
    arguments it checks are the ones the tool receives, whatever the agent's
    or the caller's own capabilities do around it. Anything else is the
    wrapped agent's (``tool_plain``, ``override``, ``toolsets``…), and a tool
    added through it is gated too, the gate being per run, not per tool.
    """

    def __init__(
        self, wrapped: AbstractAgent[Any, Any], gate: PolicyGateCapability
    ) -> None:
        super().__init__(wrapped)
        self.gate = gate

    @asynccontextmanager
    async def iter(
        self, *args: Any, **kwargs: Any
    ) -> AsyncIterator[AgentRun[Any, Any]]:
        # *args/**kwargs: iter's keywords differ across the supported pydantic_ai
        # versions, and only `capabilities` is ours to touch.
        kwargs["capabilities"] = [*(kwargs.get("capabilities") or ()), self.gate]
        async with super().iter(*args, **kwargs) as run:
            yield run

    def __getattr__(self, name: str) -> Any:
        """Delegate what the wrapper does not define to the wrapped agent."""
        if name == "wrapped":  # not set yet (a copy, an unpickle): no recursion
            raise AttributeError(name)
        return getattr(self.wrapped, name)
