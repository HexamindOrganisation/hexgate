"""Version-compat probe for the pydantic_ai adapter.

Wrap seam: a capability's ``wrap_tool_execute``, added to every run by a
``WrapperAgent`` subclass through ``iter(capabilities=...)`` (both public). It
gates every tool call, whichever toolset the tool comes from (#466). See
``hexgate/adapters/pydantic_ai/gate.py``.
"""

from __future__ import annotations

import os

import pytest

from tests.framework_compat import _probe
from tests.framework_compat._probe import ALLOWED_TOOL, DENIED_TOOL, DENY_MARKER
from tests.framework_compat.conftest import AGENT_NAMES

pytestmark = pytest.mark.framework_compat

# Tier 2 talks to a real model; Tier 0/1 use pydantic_ai's TestModel so no
# provider key is needed at construction and the seam test stays offline.
MODEL = "openai:gpt-4o-mini"


def _build_wrapped(model=None, *, denied_in_toolsets=False):
    from pydantic_ai import Agent
    from pydantic_ai.toolsets import FunctionToolset

    from hexgate.adapters.pydantic_ai import wrap_pydantic_agent

    if model is None:
        from pydantic_ai.models.test import TestModel

        model = TestModel()
    if denied_in_toolsets:

        def delete_user(user_id: str) -> str:
            _probe.record_execution(DENIED_TOOL)
            return f"deleted {user_id}"

        agent = Agent(
            model,
            name=AGENT_NAMES["pydantic"],
            toolsets=[FunctionToolset([delete_user])],
        )
    else:
        agent = Agent(model, name=AGENT_NAMES["pydantic"])

        @agent.tool_plain(name=DENIED_TOOL)
        def delete_user_tool(user_id: str) -> str:
            _probe.record_execution(DENIED_TOOL)
            return f"deleted {user_id}"

    @agent.tool_plain
    def get_weather(city: str) -> str:
        _probe.record_execution(ALLOWED_TOOL)
        return f"{city}: sunny, 21C"

    return wrap_pydantic_agent(agent=agent)


def test_contract():
    """Tier 0 — the public surfaces the gate relies on still exist."""
    import inspect

    from pydantic_ai.agent import WrapperAgent
    from pydantic_ai.capabilities import AbstractCapability
    from pydantic_ai.exceptions import ModelRetry  # noqa: F401

    assert hasattr(AbstractCapability, "wrap_tool_execute")
    assert "capabilities" in inspect.signature(WrapperAgent.iter).parameters


@pytest.mark.parametrize("denied_in_toolsets", [False, True], ids=["tools", "toolsets"])
async def test_deny_path_blocks_and_does_not_execute(probe_context, denied_in_toolsets):
    """Tier 1 — a run with the denied tool, offered through tools= or through
    toolsets=, feeds the denial back to the model and never runs the tool."""
    from pydantic_ai.exceptions import UnexpectedModelBehavior

    wrapped = _build_wrapped(denied_in_toolsets=denied_in_toolsets)
    with probe_context.sync_scope():
        # TestModel calls every tool; the denial is a retry, repeated until the
        # retry budget is spent.
        async with wrapped._agent.iter("go") as run:
            with pytest.raises(UnexpectedModelBehavior):
                async for _ in run:
                    pass
            # The denial reaches the model as a retry prompt, or, from 2.x on,
            # as a failed tool return: look for it in any part.
            fed_back = [
                str(getattr(part, "content", ""))
                for message in run.all_messages()
                for part in message.parts
            ]
    assert any(DENY_MARKER in content for content in fed_back)
    assert not _probe.was_executed(DENIED_TOOL)


def test_allow_decision(probe_context):
    """Tier 1 — the resolved policy allows the allowed tool."""
    wrapped = _build_wrapped()
    with probe_context.sync_scope():
        decision = wrapped._binding.enforcer.decide(ALLOWED_TOOL, {"city": "Paris"})
    assert decision.allowed


@pytest.mark.skipif(
    not os.environ.get("OPENAI_API_KEY"), reason="Tier 2 e2e needs OPENAI_API_KEY"
)
async def test_e2e_allow_executes(probe_context):
    """Tier 2 — a full model run drives the seam and runs the allowed tool."""
    wrapped = _build_wrapped(model=MODEL)
    await wrapped.run("What is the weather in Tokyo?", hexgate_context=probe_context)
    assert _probe.was_executed(ALLOWED_TOOL)
