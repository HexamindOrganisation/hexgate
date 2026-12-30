"""Tests for the pydantic_ai adapter agent wrapper entry point (phase 7).

The allow-all ``build_policy_set`` placeholder is gone: wrap-time policy
comes from :func:`resolve_policy` (platform / local override; fail-loud on
a 404). These tests stub that seam so no platform is needed.
"""

from __future__ import annotations

from collections.abc import Callable
from types import ModuleType
from typing import Any

import pytest
from pydantic_ai import Agent
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import Tool

from hexgate.adapters.pydantic_ai import wrapper as wrapper_mod
from hexgate.adapters.pydantic_ai.agent import HexgatePydanticAgent
from hexgate.adapters.pydantic_ai.gate import GatedAgent, PolicyGateCapability
from hexgate.adapters.pydantic_ai.wrapper import _clone_agent, wrap_pydantic_agent
from hexgate.security import AgentPolicy, BaseToolPolicy, PolicySet, ResolvedPolicy
from hexgate.security.enforcer import PolicyEnforcer
from hexgate.security.policy_set import DEFAULT_ROLE_NAME


def _allow_all(tool_names: list[str]) -> PolicySet:
    return PolicySet(
        {
            DEFAULT_ROLE_NAME: AgentPolicy(
                tools={n: BaseToolPolicy(mode="allow") for n in tool_names}
            )
        }
    )


@pytest.fixture(autouse=True)
def _stub_resolve(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Stub the platform resolve seam with an allow-all engine.

    Wrapper mechanics (clone, toolset, key resolution) are what these
    tests cover; resolution itself is covered by the binding tests."""
    captured: dict[str, Any] = {}

    def fake_resolve(
        name: str, *, api_key: str, client: object = None
    ) -> ResolvedPolicy:
        captured.update(name=name, key=api_key)
        return ResolvedPolicy(_allow_all(["echo", "shout"]), None)

    monkeypatch.setattr(wrapper_mod, "resolve_policy", fake_resolve)
    return captured


def _make_agent(name: str | None = "my-agent", *, with_tools: bool = True) -> Agent:
    """Build a pydantic_ai Agent backed by a TestModel for wrapper tests."""

    def echo(text: str) -> str:
        """Echo the input back."""
        return f"echo:{text}"

    def shout(text: str) -> str:
        """Shout the input back."""
        return f"SHOUT:{text}"

    tools: list[Tool] = (
        [Tool(echo, name="echo"), Tool(shout, name="shout")] if with_tools else []
    )
    return Agent(TestModel(), name=name, tools=tools)


def test_clone_agent_instruments_a_copy_and_leaves_the_original() -> None:
    """The copy is instrumented; the caller's agent and its tools are untouched."""
    agent = _make_agent()
    tools = dict(agent._function_toolset.tools)

    clone = _clone_agent(agent)

    assert clone is not agent
    assert clone.instrument is True
    assert agent.instrument is not True
    assert agent._function_toolset.tools == tools


def test_wrap_runs_a_gated_copy_of_the_agent() -> None:
    """The proxy runs a GatedAgent around a copy, its gate on the binding's
    enforcer: a policy refresh reaches the gate, no re-wrap."""
    agent = _make_agent()

    wrapped = wrap_pydantic_agent(agent=agent, api_key="k")

    assert isinstance(wrapped._agent, GatedAgent)
    assert wrapped._agent.wrapped is not agent
    assert isinstance(wrapped._agent.gate, PolicyGateCapability)
    assert wrapped._binding is not None
    assert wrapped._agent.gate._enforcer is wrapped._binding.enforcer


def test_wrap_pydantic_agent_returns_hexgate_proxy() -> None:
    """Return a HexgatePydanticAgent populated with agent name and api key."""
    agent = _make_agent()

    wrapped = wrap_pydantic_agent(agent=agent, api_key="hexgate-key")

    assert isinstance(wrapped, HexgatePydanticAgent)
    assert wrapped._api_key == "hexgate-key"
    assert wrapped._agent_name == "my-agent"


def test_wrap_pydantic_agent_does_not_mutate_original_agent() -> None:
    """Wrapping must clone the agent so the input agent stays usable: its
    tools keep their own functions."""
    agent = _make_agent()
    calls = {
        n: t.function_schema.call for n, t in agent._function_toolset.tools.items()
    }

    wrapped = wrap_pydantic_agent(agent=agent, api_key="k")

    assert wrapped._agent is not agent
    assert {
        n: t.function_schema.call for n, t in agent._function_toolset.tools.items()
    } == calls


def test_wrap_pydantic_agent_falls_back_to_env_var(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Resolve the API key from HEXGATE_API_KEY when no explicit key is given."""
    monkeypatch.setenv("HEXGATE_API_KEY", "from-env")
    agent = _make_agent()

    wrapped = wrap_pydantic_agent(agent=agent)

    assert wrapped._api_key == "from-env"


def test_wrap_pydantic_agent_prefers_explicit_api_key_over_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The explicit api_key argument wins over HEXGATE_API_KEY when both are set."""
    monkeypatch.setenv("HEXGATE_API_KEY", "from-env")

    wrapped = wrap_pydantic_agent(agent=_make_agent(), api_key="explicit")

    assert wrapped._api_key == "explicit"


def test_wrap_pydantic_agent_raises_when_no_api_key_available(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject construction when neither argument nor env var supplies a key."""
    monkeypatch.delenv("HEXGATE_API_KEY", raising=False)

    with pytest.raises(ValueError, match="No API key provided"):
        wrap_pydantic_agent(agent=_make_agent())


def test_wrap_pydantic_agent_raises_when_api_key_is_empty_string(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Treat an empty HEXGATE_API_KEY env var the same as missing."""
    monkeypatch.setenv("HEXGATE_API_KEY", "")

    with pytest.raises(ValueError, match="No API key provided"):
        wrap_pydantic_agent(agent=_make_agent(), api_key="")


def test_wrap_pydantic_agent_uses_default_name_when_agent_has_none() -> None:
    """Fall back to 'default' when the wrapped agent has no `name`."""
    agent = _make_agent(name=None)

    wrapped = wrap_pydantic_agent(agent=agent, api_key="k")

    assert wrapped._agent_name == "default"


def test_wrap_pydantic_agent_with_no_tools() -> None:
    """An agent with no tools wraps cleanly."""
    agent = _make_agent(with_tools=False)

    wrapped = wrap_pydantic_agent(agent=agent, api_key="k")

    assert wrapped._agent._function_toolset.tools == {}


# ---------------------------------------------------------------------------
# Phase 7 — resolved policy, binding attachment, loud failures
# ---------------------------------------------------------------------------


def test_wrap_attaches_binding_sharing_the_tools_enforcer() -> None:
    """The proxy carries a binding whose enforcer is the one the gate
    consults — a refresh swap reaches every tool call, no re-wrap."""
    wrapped = wrap_pydantic_agent(agent=_make_agent(), api_key="k")

    assert wrapped._binding is not None
    assert isinstance(wrapped._binding.enforcer, PolicyEnforcer)
    assert wrapped._binding.enforcer.agent_name == "my-agent"


def test_wrap_shares_one_client_across_policy_and_enforcer(
    monkeypatch: pytest.MonkeyPatch,
    enforcer_clients: Callable[[ModuleType], list[Any]],
) -> None:
    """The policy resolver's client also builds the enforcer, so usage reads and
    audit follow the policy's platform."""
    seen: dict[str, Any] = {}

    def fake_resolve(
        name: str, *, api_key: str, client: object = None
    ) -> ResolvedPolicy:
        seen["policy"] = client
        return ResolvedPolicy(_allow_all(["echo", "shout"]), None)

    monkeypatch.setattr(wrapper_mod, "resolve_policy", fake_resolve)
    clients = enforcer_clients(wrapper_mod)

    wrap_pydantic_agent(agent=_make_agent(), api_key="k")

    assert seen["policy"] is not None
    assert clients == [seen["policy"]]


@pytest.mark.asyncio
async def test_wrap_enforces_the_resolved_policy_on_every_toolset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A deny-by-default engine from resolve blocks the tools, a toolsets=
    one too (#466): neither body runs."""
    from pydantic_ai.exceptions import UnexpectedModelBehavior
    from pydantic_ai.toolsets import FunctionToolset

    monkeypatch.setattr(
        wrapper_mod,
        "resolve_policy",
        lambda name, *, api_key, client=None: ResolvedPolicy(
            PolicySet(
                {
                    DEFAULT_ROLE_NAME: AgentPolicy.model_validate(
                        {"default_policy": {"mode": "deny"}}
                    )
                }
            ),
            None,
        ),
    )
    ran: list[str] = []

    def echo(text: str) -> str:
        """Echo the input back."""
        ran.append("echo")
        return text

    def drop(table: str) -> str:
        """Drop a table."""
        ran.append("drop")
        return table

    agent = Agent(
        TestModel(),
        name="my-agent",
        tools=[Tool(echo)],
        toolsets=[FunctionToolset([drop])],
    )

    wrapped = wrap_pydantic_agent(agent=agent, api_key="k")

    with pytest.raises(UnexpectedModelBehavior):
        await wrapped._agent.run("go")
    assert ran == []


def test_wrap_falls_back_to_stamped_guards(monkeypatch: pytest.MonkeyPatch) -> None:
    """A stamped agent wrapped without guards= builds its pipeline from the stamp,
    so the guards its manifest declares actually run (review #1)."""
    from hexgate.guards import attach_guards, before_tool

    @before_tool
    def g(call: Any) -> None:
        return None

    captured: dict[str, Any] = {}
    real_build = wrapper_mod.build_pipeline

    def _spy(guards: Any, **kw: Any) -> Any:
        captured["guards"] = list(guards or [])
        return real_build(guards, **kw)

    monkeypatch.setattr(wrapper_mod, "build_pipeline", _spy)
    agent = attach_guards(_make_agent(), [g])
    wrap_pydantic_agent(agent=agent, api_key="k")
    assert captured["guards"] == [g]
