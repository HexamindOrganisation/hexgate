"""``create_agent(attributes_schema=...)`` stamps the contract, and rebuilds keep it.

A rebuild that dropped the stamp would register a policy-bound agent without
the contract it declared.
"""

from __future__ import annotations

from typing import Literal

import pytest
from langchain_core.tools import tool
from pydantic import BaseModel

from hexgate.agents import factory
from hexgate.agents.factory import HexgateAgent
from hexgate.guards import before_tool
from hexgate.manifest import create_manifest
from hexgate.manifest.attributes import (
    normalize_attributes_schema,
    read_attributes_schema,
)
from hexgate.security.policy_set import load_policy_set_from_dict

_GOVERNANCE_ENV = (
    "HEXGATE_API_KEY",
    "HEXGATE_LOCAL_POLICY",
    "HEXGATE_BIND_AGENTS",
    "HEXGATE_LOCAL_MODE",
)


class CallerAttributes(BaseModel):
    department: Literal["finance", "hr"]
    clearance_level: int


@tool
def echo(text: str) -> str:
    """Echo the input back."""
    return text


@before_tool
def g_keep(call: object) -> None:
    """A named guard."""
    return None


@pytest.fixture()
def graph_builds(monkeypatch: pytest.MonkeyPatch) -> list[dict]:
    """Hermetic construction: stubbed graph build and handler, no governance env."""
    calls: list[dict] = []

    def fake_build(**kwargs: object) -> str:
        calls.append(kwargs)
        return "graph"

    monkeypatch.setattr(factory, "create_langchain_agent", fake_build)
    monkeypatch.setattr(factory, "get_langfuse_handler", lambda **kw: "handler")
    for var in _GOVERNANCE_ENV:
        monkeypatch.delenv(var, raising=False)
    return calls


def _agent() -> HexgateAgent:
    return HexgateAgent(
        graph="graph",
        model="m",
        tools=[echo],
        system_prompt=None,
        name="bot",
        attributes_schema=CallerAttributes,
    )


def test_create_agent_stamps_the_contract(graph_builds: list[dict]) -> None:
    agent, _ = factory.create_agent(
        "m", tools=[], name="declared", attributes_schema=CallerAttributes
    )
    expected = normalize_attributes_schema(CallerAttributes)
    assert read_attributes_schema(agent) == expected
    assert create_manifest(agent).attributes_schema == expected


def test_create_agent_bad_type_raises_before_the_graph_build(
    graph_builds: list[dict],
) -> None:
    with pytest.raises(TypeError, match="'score'"):
        factory.create_agent(
            "m", tools=[], name="bad", attributes_schema={"score": float}
        )
    assert graph_builds == []


def test_create_agent_without_contract_has_no_stamp(graph_builds: list[dict]) -> None:
    agent, _ = factory.create_agent("m", tools=[], name="plain")
    assert read_attributes_schema(agent) is None
    assert create_manifest(agent).attributes_schema is None


def test_with_tools_carries_the_contract(graph_builds: list[dict]) -> None:
    agent = _agent()
    assert read_attributes_schema(agent.with_tools([echo])) == read_attributes_schema(
        agent
    )


def test_enforce_policy_guards_only_carries_the_contract(
    graph_builds: list[dict],
) -> None:
    agent = _agent()
    rebuilt = agent.enforce_policy(None, guards=[g_keep])
    assert read_attributes_schema(rebuilt) == read_attributes_schema(agent)


def test_enforce_policy_with_a_policy_carries_the_contract(
    graph_builds: list[dict],
) -> None:
    agent = _agent()
    policy = load_policy_set_from_dict({"roles": {"default": {"tools": {}}}})
    rebuilt = agent.enforce_policy(policy)
    assert rebuilt is not agent
    assert read_attributes_schema(rebuilt) == read_attributes_schema(agent)
