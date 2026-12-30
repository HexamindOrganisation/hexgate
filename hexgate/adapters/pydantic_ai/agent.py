"""Proxy around a pydantic_ai ``Agent`` for Hexgate-aware calls."""

from __future__ import annotations

import logging
from contextlib import (
    AbstractAsyncContextManager,
    AbstractContextManager,
    asynccontextmanager,
)
from typing import TYPE_CHECKING, Any, AsyncIterator

from langfuse import get_client
from pydantic_ai import Agent
from pydantic_ai.agent import AbstractAgent, AgentRun, AgentRunResult
from pydantic_ai.result import StreamedRunResult

from hexgate.adapters._common import (
    abind,
    aprepare_run,
    bind,
    prepare_run,
)
from hexgate.adapters.pydantic_ai.usage import emit_run_messages, emit_run_usage
from hexgate.runtime import HexgateContext

if TYPE_CHECKING:
    from hexgate.security.bans import BanGate
    from hexgate.security.binding import PolicyBinding

_log = logging.getLogger(__name__)


class HexgatePydanticAgent:
    """Proxy around a pydantic_ai ``Agent`` that opens a HexgateContext scope per call.

    The wrapped agent gates every tool call of every run itself (a
    :class:`~hexgate.adapters.pydantic_ai.gate.GatedAgent`, built by
    :func:`wrap_pydantic_agent`). This proxy pushes the active
    :class:`HexgateContext` onto the contextvar and propagates identity into
    Langfuse spans. ``hexgate_context`` is per-call, so one proxy serves many
    users concurrently. When a policy binding is attached, every run
    method refreshes it first (fail-soft; 304 when unchanged).
    """

    def __init__(
        self,
        *,
        agent: AbstractAgent[Any, Any],
        api_key: str,
        agent_name: str,
        binding: PolicyBinding | None = None,
        ban_gate: BanGate | None = None,
    ) -> None:
        self._agent = agent
        self._binding = binding
        self._ban_gate = ban_gate
        self._api_key = api_key
        self._agent_name = agent_name
        self._langfuse = get_client()
        self._setup_observability()

    async def _refresh_async(self) -> None:
        """Refresh the policy binding, if attached (async entry points)."""
        if self._binding is not None:
            await self._binding.refresh_async()

    def _refresh(self) -> None:
        """Refresh the policy binding, if one is attached (sync entry points)."""
        if self._binding is not None:
            self._binding.refresh()

    def _setup_observability(self) -> None:
        """Globally instrument all pydantic_ai Agents (idempotent)."""
        Agent.instrument_all()

    def _abind(
        self, context: HexgateContext, method: str
    ) -> AbstractAsyncContextManager[None]:
        """Async HexgateContext scope + run facts + Langfuse propagation.
        See :func:`hexgate.adapters._common.abind`."""
        return abind(
            context, self._agent_name, self._tag(method), api_key=self._api_key
        )

    def _bind(
        self, context: HexgateContext, method: str
    ) -> AbstractContextManager[None]:
        """Sync mirror of :meth:`_abind`."""
        return bind(context, self._agent_name, self._tag(method), api_key=self._api_key)

    @staticmethod
    def _tag(method: str) -> str:
        return f"pydantic_ai.agent.{method}"

    def _emit_run_events(self, result: Any, *, completed: bool = True) -> None:
        """Transcript, and token usage when the run actually finished. Called
        inside the bound scope, and both resolve the model through the same
        ``_resolve_model``, so the two rows cannot disagree about it.

        ``completed`` gates them differently. Usage is dropped outright, since
        pydantic_ai reports 0 tokens until a run ends. The transcript is still
        emitted — a run someone cut short is the one an incident review asks
        about — but records no completion, because the last response of an
        unfinished run is a mid-run tool call rather than an answer. The
        transcript goes first so a raise while reading usage cannot take it
        down too.

        Both are guarded: this runs from a ``finally``, where an exception
        would replace the one the caller is already unwinding.
        """
        emit_run_messages(
            self._agent_name,
            self._agent,
            result,
            api_key=self._api_key,
            completed=completed,
        )
        if not completed:
            return
        try:
            emit_run_usage(self._agent_name, self._agent, result, api_key=self._api_key)
        except Exception:
            _log.exception("emit_run_usage raised; ignoring")

    async def run(
        self,
        *args: Any,
        hexgate_context: HexgateContext,
        **kwargs: Any,
    ) -> AgentRunResult[Any]:
        """Run the agent asynchronously inside a HexgateContext scope."""
        await aprepare_run(
            self._refresh_async(),
            self._ban_gate,
            hexgate_context,
            binding=self._binding,
        )
        async with self._abind(hexgate_context, "run"):
            result = await self._agent.run(*args, **kwargs)
            self._emit_run_events(result)
            return result

    def run_sync(
        self,
        *args: Any,
        hexgate_context: HexgateContext,
        **kwargs: Any,
    ) -> AgentRunResult[Any]:
        """Run the agent synchronously inside a HexgateContext scope."""
        prepare_run(
            self._refresh,
            self._ban_gate,
            hexgate_context,
            binding=self._binding,
        )
        with self._bind(hexgate_context, "run_sync"):
            result = self._agent.run_sync(*args, **kwargs)
            self._emit_run_events(result)
            return result

    @asynccontextmanager
    async def run_stream(
        self,
        *args: Any,
        hexgate_context: HexgateContext,
        **kwargs: Any,
    ) -> AsyncIterator[StreamedRunResult[Any, Any]]:
        """Stream the agent response asynchronously inside a HexgateContext scope."""
        await aprepare_run(
            self._refresh_async(),
            self._ban_gate,
            hexgate_context,
            binding=self._binding,
        )
        async with self._abind(hexgate_context, "run_stream"):
            async with self._agent.run_stream(*args, **kwargs) as result:
                try:
                    yield result
                finally:
                    # In a finally, not after the yield: a caller who cancels or
                    # whose body raises — a dropped connection, a timeout — is
                    # how a stream actually gets aborted, and that is the run
                    # whose prompt an incident review wants. pydantic's counts
                    # are 0 until the run completes, so usage is still dropped;
                    # the transcript lands without a completion.
                    self._emit_run_events(result, completed=result.is_complete)

    @asynccontextmanager
    async def iter(
        self,
        *args: Any,
        hexgate_context: HexgateContext,
        **kwargs: Any,
    ) -> AsyncIterator[AgentRun[Any, Any]]:
        """Iterate over the agent execution graph asynchronously."""
        await aprepare_run(
            self._refresh_async(),
            self._ban_gate,
            hexgate_context,
            binding=self._binding,
        )
        async with self._abind(hexgate_context, "iter"):
            async with self._agent.iter(*args, **kwargs) as run:
                try:
                    yield run
                finally:
                    self._emit_run_events(run, completed=run.result is not None)

    def __getattr__(self, name: str) -> Any:
        """Delegate unknown attributes to the wrapped agent.

        Only the wrapped run methods (run/run_sync/run_stream/iter) enforce the
        ban gate + HexgateContext scope; methods reached here (to_a2a, to_ag_ui, …) bypass
        them.
        """
        return getattr(self._agent, name)
