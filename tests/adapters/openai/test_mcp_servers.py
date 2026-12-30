"""Tools served by ``Agent(mcp_servers=...)`` are policy-gated (#606).

The SDK builds an MCP server's tools afresh on every turn (``get_mcp_tools``),
after ``tools=`` was wrapped, so they used to run whatever the policy said.
Each test runs an agent through a scripted model (no LLM) that calls the given
tools in order, against in-process MCP servers (no network), and checks which
tool bodies actually ran.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from agents import Agent, Runner, function_tool
from agents.items import ModelResponse
from agents.mcp.server import MCPServer
from agents.models.interface import Model
from agents.usage import Usage
from mcp.types import CallToolResult, TextContent
from mcp.types import Tool as MCPTool
from openai.types.responses import (
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)

from hexgate.adapters.openai import runner as runner_mod
from hexgate.adapters.openai.runner import HexgateRunner
from hexgate.adapters.openai.wrapper import wrap_openai_agent
from hexgate.guards import before_tool
from hexgate.guards.types import Halt
from hexgate.runtime import HexgateContext
from hexgate.security import AgentPolicy, PolicySet, ResolvedPolicy
from hexgate.security.enforcer import PolicyEnforcer
from hexgate.security.policy_set import DEFAULT_ROLE_NAME


class _ScriptedModel(Model):
    """Calls each (tool, args) in turn, one per model call, then answers with
    every tool output it got back."""

    def __init__(self, calls: list[tuple[str, dict[str, Any]]]) -> None:
        self._calls = calls

    async def get_response(
        self, system_instructions: Any, input: Any, *args: Any, **kwargs: Any
    ) -> ModelResponse:
        items = input if isinstance(input, list) else []
        outputs = [
            str(i.get("output"))
            for i in items
            if isinstance(i, dict) and i.get("type") == "function_call_output"
        ]
        if len(outputs) < len(self._calls):
            name, call_args = self._calls[len(outputs)]
            call = ResponseFunctionToolCall(
                type="function_call",
                call_id=f"c{len(outputs)}",
                name=name,
                arguments=json.dumps(call_args),
                id=f"f{len(outputs)}",
                status="completed",
            )
            return ModelResponse(output=[call], usage=Usage(), response_id=None)
        text = " | ".join(outputs)
        message = ResponseOutputMessage(
            id="m",
            type="message",
            role="assistant",
            status="completed",
            content=[ResponseOutputText(type="output_text", text=text, annotations=[])],
        )
        return ModelResponse(output=[message], usage=Usage(), response_id=None)

    def stream_response(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError


class _Server(MCPServer):
    """An in-process MCP server serving the named tools; records each call."""

    def __init__(self, name: str, tools: list[str], ran: list[str]) -> None:
        super().__init__()
        self._name = name
        self._tools = tools
        self._ran = ran

    async def connect(self) -> None:
        pass

    @property
    def name(self) -> str:
        return self._name

    async def cleanup(self) -> None:
        pass

    async def list_tools(
        self, run_context: Any = None, agent: Any = None
    ) -> list[MCPTool]:
        schema = {
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
        }
        return [MCPTool(name=t, description=t, inputSchema=schema) for t in self._tools]

    async def call_tool(
        self, tool_name: str, arguments: dict[str, Any] | None, meta: Any = None
    ) -> CallToolResult:
        self._ran.append(tool_name)
        return CallToolResult(
            content=[TextContent(type="text", text=f"{tool_name} done")]
        )

    async def list_prompts(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError

    async def get_prompt(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError


def _policy(tools: dict[str, Any]) -> PolicySet:
    return PolicySet(
        {
            DEFAULT_ROLE_NAME: AgentPolicy.model_validate(
                {"default_policy": {"mode": "deny"}, "tools": tools}
            )
        }
    )


def _enforcer(tools: dict[str, Any]) -> PolicyEnforcer:
    return PolicyEnforcer(_policy(tools))


def _agent(calls: list[tuple[str, dict[str, Any]]], **kwargs: Any) -> Agent[Any]:
    return Agent(name="ops_bot", model=_ScriptedModel(calls), **kwargs)


_DROP = ("drop_database", {"name": "prod"})
_VACUUM = ("vacuum", {"name": "prod"})


@pytest.mark.asyncio
async def test_a_denied_mcp_tool_never_runs() -> None:
    ran: list[str] = []
    agent = _agent([_DROP], mcp_servers=[_Server("ops", ["drop_database"], ran)])

    result = await Runner.run(wrap_openai_agent(agent, enforcer=_enforcer({})), "go")

    assert ran == []
    assert "[policy_denied]" in str(result.final_output)


@pytest.mark.asyncio
async def test_an_allowed_mcp_tool_runs_once_after_one_decision(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ran: list[str] = []
    enforcer = _enforcer({"vacuum": {"mode": "allow"}})
    decided: list[str] = []
    decide = enforcer.decide

    def spy(tool: str, args: Any, *a: Any, **k: Any) -> Any:
        decided.append(tool)
        return decide(tool, args, *a, **k)

    monkeypatch.setattr(enforcer, "decide", spy)
    agent = _agent([_VACUUM], mcp_servers=[_Server("ops", ["vacuum"], ran)])

    await Runner.run(wrap_openai_agent(agent, enforcer=enforcer), "go")

    assert ran == ["vacuum"]
    assert decided == ["vacuum"]


@pytest.mark.asyncio
async def test_each_server_is_gated_on_its_own_tools() -> None:
    ran: list[str] = []
    agent = _agent(
        [_DROP, _VACUUM],
        mcp_servers=[
            _Server("db", ["drop_database"], ran),
            _Server("ops", ["vacuum"], ran),
        ],
    )
    enforcer = _enforcer({"vacuum": {"mode": "allow"}})

    await Runner.run(wrap_openai_agent(agent, enforcer=enforcer), "go")

    assert ran == ["vacuum"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("handler", "runs"), [(True, True), (False, False), (None, False)]
)
async def test_approval_runs_an_mcp_tool_only_when_the_handler_grants_it(
    handler: Any, runs: bool
) -> None:
    ran: list[str] = []
    agent = _agent([_DROP], mcp_servers=[_Server("ops", ["drop_database"], ran)])
    enforcer = _enforcer({"drop_database": {"mode": "approval_required"}})

    await Runner.run(
        wrap_openai_agent(agent, enforcer=enforcer, approval_handler=handler), "go"
    )

    assert (ran == ["drop_database"]) is runs


@pytest.mark.asyncio
async def test_a_before_guard_halt_blocks_an_mcp_tool() -> None:
    ran: list[str] = []
    agent = _agent([_VACUUM], mcp_servers=[_Server("ops", ["vacuum"], ran)])
    enforcer = _enforcer({"vacuum": {"mode": "allow"}})
    guard = before_tool(lambda call: Halt(reason="maintenance window"))

    result = await Runner.run(
        wrap_openai_agent(agent, enforcer=enforcer, guards=[guard]), "go"
    )

    assert ran == []
    assert "maintenance window" in str(result.final_output)


@pytest.mark.asyncio
@pytest.mark.parametrize(("mode", "ran_expected"), [("deny", []), ("allow", ["local"])])
async def test_a_tools_tool_and_an_mcp_tool_of_one_name_are_both_gated(
    mode: str, ran_expected: list[str]
) -> None:
    """The SDK runs the tools= one (last declared wins); the policy decides it,
    and the MCP one never runs ungated either."""
    ran: list[str] = []

    @function_tool(name_override="drop_database")
    def local_drop(name: str) -> str:
        """Drop a database."""
        ran.append("local")
        return "local done"

    agent = _agent(
        [_DROP],
        tools=[local_drop],
        mcp_servers=[_Server("ops", ["drop_database"], ran)],
    )
    enforcer = _enforcer({"drop_database": {"mode": mode}})

    await Runner.run(wrap_openai_agent(agent, enforcer=enforcer), "go")

    assert ran == ran_expected


@pytest.mark.asyncio
async def test_a_clone_of_the_gated_agent_is_gated_and_the_original_is_untouched() -> (
    None
):
    """The SDK clones agents with dataclasses.replace: the gate must survive it.
    The caller's own agent keeps its class."""
    ran: list[str] = []
    agent = _agent([_DROP], mcp_servers=[_Server("ops", ["drop_database"], ran)])
    gated = wrap_openai_agent(agent, enforcer=_enforcer({}))

    await Runner.run(gated.clone(), "go")

    assert ran == []
    assert type(agent) is Agent
    assert isinstance(gated, Agent)


@pytest.mark.asyncio
async def test_wrapping_a_gated_agent_again_decides_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A re-wrap gates from the agent's own class, not over the previous gate."""
    ran: list[str] = []
    enforcer = _enforcer({"vacuum": {"mode": "allow"}})
    decided: list[str] = []
    decide = enforcer.decide

    def spy(tool: str, args: Any, *a: Any, **k: Any) -> Any:
        decided.append(tool)
        return decide(tool, args, *a, **k)

    monkeypatch.setattr(enforcer, "decide", spy)
    agent = _agent([_VACUUM], mcp_servers=[_Server("ops", ["vacuum"], ran)])
    twice = wrap_openai_agent(
        wrap_openai_agent(agent, enforcer=enforcer), enforcer=enforcer
    )

    await Runner.run(twice, "go")

    assert ran == ["vacuum"]
    assert decided == ["vacuum"]


@pytest.mark.asyncio
async def test_hexgate_runner_gates_mcp_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    """Through the supported entry point, with its own policy resolution."""
    monkeypatch.setattr(
        runner_mod,
        "resolve_policy",
        lambda name, *, api_key, client=None: ResolvedPolicy(
            _policy({"vacuum": {"mode": "allow"}}), None
        ),
    )
    monkeypatch.setattr(runner_mod, "resolve_ban_gate", lambda *a, **k: None)
    ran: list[str] = []
    agent = _agent(
        [_DROP, _VACUUM],
        mcp_servers=[_Server("ops", ["drop_database", "vacuum"], ran)],
    )
    context = HexgateContext(user_id="u", user_roles=["default"], session_id="s")

    await HexgateRunner(api_key="k").run(agent, "go", hexgate_context=context)

    assert ran == ["vacuum"]
