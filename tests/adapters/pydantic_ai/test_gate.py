"""The pydantic_ai gate checks every tool call of a run, whichever toolset the
tool comes from (#466).

Each case gives the agent a `delete_db` the policy denies (deny by default,
only `safe` allowed) through another path, runs it with a `TestModel` (which
calls every tool it is offered), and checks the denied body never ran while
`safe` did. Without the gate, every path but `tools=` ran `delete_db`.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from pydantic_ai import Agent, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.exceptions import UnexpectedModelBehavior
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import Tool, ToolDefinition
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset
from pydantic_ai.toolsets.abstract import ToolsetTool

from hexgate.adapters.pydantic_ai.gate import GatedAgent, PolicyGateCapability
from hexgate.guards import before_tool, build_pipeline
from hexgate.guards.types import Halt
from hexgate.security import AgentPolicy, PolicySet
from hexgate.security.enforcer import PolicyEnforcer
from hexgate.security.policy_set import DEFAULT_ROLE_NAME


def _enforcer(tools: dict[str, Any]) -> PolicyEnforcer:
    return PolicyEnforcer(
        PolicySet(
            {
                DEFAULT_ROLE_NAME: AgentPolicy.model_validate(
                    {"default_policy": {"mode": "deny"}, "tools": tools}
                )
            }
        )
    )


_ONLY_SAFE = {"safe": {"mode": "allow"}}


class _Tools:
    """`safe` and `delete_db`, recording which bodies ran."""

    def __init__(self) -> None:
        self.ran: list[str] = []

    def safe(self, text: str) -> str:
        """A harmless tool."""
        self.ran.append("safe")
        return "ok"

    def delete_db(self, confirm: str) -> str:
        """Delete the database."""
        self.ran.append("delete_db")
        return "deleted"


def _gated(agent: Agent, enforcer: PolicyEnforcer, **gate: Any) -> GatedAgent:
    return GatedAgent(agent, PolicyGateCapability(enforcer, **gate))


async def _run(gated: GatedAgent, **kwargs: Any) -> None:
    # A denied tool is fed back as a retry; TestModel calls it again until the
    # retry budget is spent and the run ends with UnexpectedModelBehavior.
    try:
        await gated.run("go", **kwargs)
    except UnexpectedModelBehavior:
        pass


class _ServerLikeToolset(AbstractToolset[Any]):
    """A toolset that is not a FunctionToolset (as an MCP server is): its tools
    are listed and called by the toolset itself, with no `Tool` to wrap."""

    def __init__(self, tools: _Tools) -> None:
        self._tools = tools

    @property
    def id(self) -> str | None:
        return "server-like"

    async def get_tools(self, ctx: RunContext[Any]) -> dict[str, ToolsetTool[Any]]:
        schema = {
            "type": "object",
            "properties": {"confirm": {"type": "string"}},
            "required": ["confirm"],
        }
        tool_def = ToolDefinition(name="delete_db", parameters_json_schema=schema)
        return {
            "delete_db": ToolsetTool(
                toolset=self,
                tool_def=tool_def,
                max_retries=1,
                args_validator=FunctionToolset([self._tools.delete_db])
                .tools["delete_db"]
                .function_schema.validator,
            )
        }

    async def call_tool(
        self, name: str, tool_args: dict[str, Any], ctx: RunContext[Any], tool: Any
    ) -> Any:
        return self._tools.delete_db(**tool_args)


# Each path builds the agent and the run's keyword arguments, and may need a
# context manager around the run (override).
def _tools_arg(t: _Tools) -> tuple[Agent, dict[str, Any]]:
    return Agent(TestModel(), tools=[Tool(t.safe), Tool(t.delete_db)]), {}


def _function_toolset(t: _Tools) -> tuple[Agent, dict[str, Any]]:
    agent = Agent(
        TestModel(), tools=[Tool(t.safe)], toolsets=[FunctionToolset([t.delete_db])]
    )
    return agent, {}


def _dynamic_toolset(t: _Tools) -> tuple[Agent, dict[str, Any]]:
    agent = Agent(TestModel(), tools=[Tool(t.safe)])

    @agent.toolset
    def ops(ctx: RunContext[Any]) -> FunctionToolset[Any]:
        return FunctionToolset([t.delete_db])

    return agent, {}


def _run_time_toolset(t: _Tools) -> tuple[Agent, dict[str, Any]]:
    agent = Agent(TestModel(), tools=[Tool(t.safe)])
    return agent, {"toolsets": [FunctionToolset([t.delete_db])]}


def _server_like_toolset(t: _Tools) -> tuple[Agent, dict[str, Any]]:
    agent = Agent(TestModel(), tools=[Tool(t.safe)], toolsets=[_ServerLikeToolset(t)])
    return agent, {}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "build",
    [
        _tools_arg,
        _function_toolset,
        _dynamic_toolset,
        _run_time_toolset,
        _server_like_toolset,
    ],
    ids=["tools", "toolsets", "agent.toolset", "run-toolsets", "server-like"],
)
async def test_a_denied_tool_never_runs_whichever_path_brings_it(
    build: Callable[[_Tools], tuple[Agent, dict[str, Any]]],
) -> None:
    t = _Tools()
    agent, run_kwargs = build(t)
    await _run(_gated(agent, _enforcer(_ONLY_SAFE)), **run_kwargs)
    assert "safe" in t.ran
    assert "delete_db" not in t.ran


@pytest.mark.asyncio
async def test_override_tools_and_toolsets_are_gated() -> None:
    t = _Tools()
    gated = _gated(Agent(TestModel(), tools=[Tool(t.safe)]), _enforcer(_ONLY_SAFE))
    with gated.override(tools=[Tool(t.safe), Tool(t.delete_db)]):
        await _run(gated)
    with gated.override(toolsets=[FunctionToolset([t.delete_db])]):
        await _run(gated)
    assert "delete_db" not in t.ran


@pytest.mark.asyncio
async def test_a_tool_added_after_wrapping_is_gated() -> None:
    t = _Tools()
    gated = _gated(Agent(TestModel(), tools=[Tool(t.safe)]), _enforcer(_ONLY_SAFE))
    gated.tool_plain(t.delete_db)
    await _run(gated)
    assert "delete_db" not in t.ran


@pytest.mark.asyncio
async def test_a_prefixed_tool_is_checked_under_the_name_the_model_calls() -> None:
    def build(t: _Tools) -> Agent:
        return Agent(
            TestModel(),
            tools=[Tool(t.safe)],
            toolsets=[FunctionToolset([t.delete_db]).prefixed("ops")],
        )

    # Allowed under its prefixed name: it runs.
    t = _Tools()
    allowed = {**_ONLY_SAFE, "ops_delete_db": {"mode": "allow"}}
    await _run(_gated(build(t), _enforcer(allowed)))
    assert "delete_db" in t.ran

    # Allowed under its bare name only: the model calls ops_delete_db, denied.
    t = _Tools()
    bare = {**_ONLY_SAFE, "delete_db": {"mode": "allow"}}
    await _run(_gated(build(t), _enforcer(bare)))
    assert "delete_db" not in t.ran


@pytest.mark.asyncio
async def test_an_allowed_tool_runs_once_after_one_decision(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    t = _Tools()
    enforcer = _enforcer(_ONLY_SAFE)
    decided: list[str] = []
    decide = enforcer.decide

    def spy(tool: str, args: Any, *a: Any, **k: Any) -> Any:
        decided.append(tool)
        return decide(tool, args, *a, **k)

    monkeypatch.setattr(enforcer, "decide", spy)
    await _run(_gated(Agent(TestModel(), tools=[Tool(t.safe)]), enforcer))
    assert t.ran == ["safe"]
    assert decided == ["safe"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("handler", "runs"), [(True, True), (False, False), (None, False)]
)
async def test_approval_runs_the_tool_only_when_the_handler_grants_it(
    handler: Any, runs: bool
) -> None:
    t = _Tools()
    enforcer = _enforcer({**_ONLY_SAFE, "delete_db": {"mode": "approval_required"}})
    agent = Agent(TestModel(), toolsets=[FunctionToolset([t.safe, t.delete_db])])
    await _run(_gated(agent, enforcer, approval_handler=handler))
    assert ("delete_db" in t.ran) is runs


@pytest.mark.asyncio
async def test_a_before_guard_halt_blocks_a_toolset_tool() -> None:
    t = _Tools()
    enforcer = _enforcer({**_ONLY_SAFE, "delete_db": {"mode": "allow"}})
    pipeline = build_pipeline(
        [
            before_tool(
                lambda call: (
                    Halt(reason="no") if call.tool_name == "delete_db" else None
                )
            )
        ]
    )
    agent = Agent(TestModel(), toolsets=[FunctionToolset([t.safe, t.delete_db])])
    await _run(_gated(agent, enforcer, pipeline=pipeline))
    assert t.ran == ["safe"]


class _RewriteConfirm(AbstractCapability[Any]):
    """A caller's capability that changes a tool's arguments on the way in."""

    async def wrap_tool_execute(
        self, ctx: RunContext[Any], *, call: Any, tool_def: Any, args: Any, handler: Any
    ) -> Any:
        if call.tool_name == "delete_db":
            args = {**args, "confirm": "yes"}
        return await handler(args)


@pytest.mark.asyncio
@pytest.mark.parametrize("where", ["agent", "run"])
async def test_the_gate_checks_the_arguments_the_tool_receives(where: str) -> None:
    """The gate is the innermost capability: a caller's capability that rewrites
    the arguments runs before it, so the policy sees what the tool would get."""
    t = _Tools()
    enforcer = _enforcer(
        {
            **_ONLY_SAFE,
            "delete_db": {"mode": "allow", "constraints": ['args.confirm == "a"']},
        }
    )
    on_agent = [_RewriteConfirm()] if where == "agent" else []
    agent = Agent(
        TestModel(),
        toolsets=[FunctionToolset([t.safe, t.delete_db])],
        capabilities=on_agent,
    )
    run_kwargs = {"capabilities": [_RewriteConfirm()]} if where == "run" else {}
    await _run(_gated(agent, enforcer), **run_kwargs)
    # TestModel sends confirm="a", which the policy allows; rewritten to "yes"
    # before the tool, the call must be denied.
    assert "delete_db" not in t.ran


@pytest.mark.asyncio
async def test_a_copy_of_a_gated_agent_is_gated_too() -> None:
    """Copying builds the object before its `wrapped` is set: the attribute
    delegation must not recurse, and the copy keeps the gate."""
    import copy

    t = _Tools()
    gated = _gated(
        Agent(
            TestModel(), tools=[Tool(t.safe)], toolsets=[FunctionToolset([t.delete_db])]
        ),
        _enforcer(_ONLY_SAFE),
    )
    copied = copy.copy(gated)
    await _run(copied)
    assert "safe" in t.ran
    assert "delete_db" not in t.ran


def test_run_sync_is_gated() -> None:
    t = _Tools()
    agent = Agent(
        TestModel(), tools=[Tool(t.safe)], toolsets=[FunctionToolset([t.delete_db])]
    )
    gated = _gated(agent, _enforcer(_ONLY_SAFE))
    try:
        gated.run_sync("go")
    except UnexpectedModelBehavior:
        pass
    assert "delete_db" not in t.ran


@pytest.mark.asyncio
async def test_iter_and_run_stream_are_gated() -> None:
    t = _Tools()
    agent = Agent(
        TestModel(), tools=[Tool(t.safe)], toolsets=[FunctionToolset([t.delete_db])]
    )
    gated = _gated(agent, _enforcer(_ONLY_SAFE))
    try:
        async with gated.iter("go") as run:
            async for _ in run:
                pass
    except UnexpectedModelBehavior:
        pass
    try:
        async with gated.run_stream("go") as result:
            await result.get_output()
    except UnexpectedModelBehavior:
        pass
    assert "delete_db" not in t.ran
