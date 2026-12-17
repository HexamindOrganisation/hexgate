"""The turn, end to end: the route, the runner and its stream, over the
framework's function model and a fake MCP server."""

import asyncio
import json
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import replace

import httpx
import pytest
import uvicorn
from pydantic_ai.exceptions import (
    ModelContextWindowExceededError,
    ModelHTTPError,
    ModelRequestTimeout,
)
from pydantic_ai.messages import (
    ModelMessage,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import AgentInfo, DeltaToolCall, FunctionModel
from sqlalchemy import select

from hexgate_assistant import agent as agent_module
from hexgate_assistant import runner
from hexgate_assistant.agent import INSTRUCTIONS
from hexgate_assistant.auth import AssistantToken, JwksTokenVerifier
from hexgate_assistant.context import TRUNCATED_MARKER, Editor, estimate_tokens
from hexgate_assistant.jwks import JwksCache
from hexgate_assistant.models import (
    AssistantMessage,
    AssistantSession,
    AssistantTurnLock,
    AssistantUsage,
)
from hexgate_assistant.server import GRACEFUL_SECONDS, SHUTDOWN_SECONDS, create_app
from hexgate_assistant.sessions import SessionStore
from tests.conftest import JWKS_URL, ORG, OTHER_PROJECT, PROJECT, SUB, jwks
from tests.fake_mcp import FakeMCP, serve, snapshot_tools

TURNS = f"/v1/assistant/projects/{PROJECT}/turns"
FILES = json.dumps(
    {
        "files": [
            {"name": "policy.yaml", "text_hash": "h-policy"},
            {"name": "caps/refund.yaml", "text_hash": "h-refund"},
        ],
        "modules": [],
    }
)
GRAPH = json.dumps({"roles": ["support"], "declared_agents": ["billing"]})
RESOLVE = ToolCallPart("policy_resolve", {"project_id": PROJECT}, "c1")

Respond = Callable[[list[ModelMessage], AgentInfo], ModelResponse]


class Gate(asyncio.Event):
    """An event that also says when something first waits on it."""

    def __init__(self) -> None:
        super().__init__()
        self.reached = asyncio.Event()

    async def wait(self) -> bool:
        self.reached.set()
        return await super().wait()


def scripted(respond: Respond, gate: asyncio.Event | None = None, gate_from: int = 0):
    """A model answering with `respond`, streamed as the agent asks. With
    `gate`, every request from the `gate_from`-th (0-based) waits for it."""
    requests = 0

    async def call(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        nonlocal requests
        requests += 1
        if gate is not None and requests > gate_from:
            await gate.wait()
        return respond(messages, info)

    async def stream(messages: list[ModelMessage], info: AgentInfo):
        for index, part in enumerate((await call(messages, info)).parts):
            if isinstance(part, TextPart):
                yield part.content
            elif isinstance(part, ToolCallPart):
                yield {
                    index: DeltaToolCall(
                        name=part.tool_name,
                        json_args=part.args_as_json_str(),
                        tool_call_id=part.tool_call_id,
                    )
                }

    return FunctionModel(call, stream_function=stream)


def tool_then_text(messages: list[ModelMessage], _info: AgentInfo) -> ModelResponse:
    """Calls RESOLVE (its result keeps the start-and-end cap), then answers with what came back."""
    for part in messages[-1].parts:
        if isinstance(part, ToolReturnPart) and part.tool_call_id == "c1":
            return ModelResponse(parts=[TextPart(f"saw: {part.content}")])
    return ModelResponse(parts=[RESOLVE])


def text(_messages: list[ModelMessage], _info: AgentInfo) -> ModelResponse:
    return ModelResponse(parts=[TextPart("ok")])


def recording(seen: list, pick: Callable[[list[ModelMessage]], object]) -> Respond:
    """Answers "ok", keeping `pick(messages)` of each request."""

    def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        seen.append(pick(messages))
        return text(messages, info)

    return respond


def last_prompt(messages: list[ModelMessage]) -> str:
    return messages[-1].parts[-1].content


@pytest.fixture
async def mcp():
    async with serve() as state:
        state.results.update(policy_list_files=FILES, policy_graph=GRAPH)
        yield state


def verifier(settings, key) -> JwksTokenVerifier:
    """The app's verifier, with the API's JWKS served from memory."""
    keys = httpx.MockTransport(lambda _: httpx.Response(200, json=jwks(key)))
    return JwksTokenVerifier(
        keys=JwksCache(JWKS_URL, httpx.AsyncClient(transport=keys)),
        issuer=settings.issuer,
        audience=settings.resource_url,
    )


@asynccontextmanager
async def platform(settings, mcp: FakeMCP, key, model: FunctionModel | None):
    """The app over its lifespan: a client with a valid token, and the
    shared turn state."""
    app = create_app(replace(settings, mcp_url=mcp.url), model=model)
    async with app.router.lifespan_context(app):
        app.state.verifier = verifier(settings, key)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://a"
        ) as client:
            client.headers["Authorization"] = f"Bearer {key.mint()}"
            yield client, app.state.turns


# Every turn here ends within seconds; a turn whose stream never ends must
# fail its test, not hang the run.
TURN_TEST_SECONDS = 30


async def post(client: httpx.AsyncClient, **body) -> httpx.Response:
    async with asyncio.timeout(TURN_TEST_SECONDS):
        return await client.post(
            TURNS, json={"session_id": None, "message": "hi", **body}
        )


async def within[T](awaitable: Awaitable[T]) -> T:
    """`awaitable`, failing the test if it outlasts a turn."""
    async with asyncio.timeout(TURN_TEST_SECONDS):
        return await awaitable


async def settle(turns: runner.Turns) -> None:
    """Wait for every turn task, as a detached browser would not."""
    if turns.running:
        await asyncio.wait(list(turns.running), timeout=10)


async def turn(client: httpx.AsyncClient, turns: runner.Turns, **body) -> list[dict]:
    """One whole turn: its events, once its task has ended."""
    async with asyncio.timeout(TURN_TEST_SECONDS):
        response = await post(client, **body)
        await settle(turns)
    assert response.status_code == 200, response.text
    return parse(response.text)


async def run_turn(settings, mcp, key, respond: Respond, **body) -> list[dict]:
    async with platform(settings, mcp, key, scripted(respond)) as (client, turns):
        return await turn(client, turns, **body)


def parse(body: str) -> list[dict]:
    return [
        json.loads(line.removeprefix("data: "))
        for line in body.split("\n")
        if line.startswith("data: ")
    ]


def kinds(events: list[dict]) -> list[str]:
    return [e["type"] for e in events]


async def rows(db, model) -> list:
    async with db() as session:
        return list(await session.scalars(select(model)))


# ——— The route ———


async def test_post_turn_happy_path(settings, mcp, key, db):
    seen: list[list[ModelMessage]] = []

    def respond(messages, info):
        seen.append(messages)
        return tool_then_text(messages, info)

    async with platform(settings, mcp, key, scripted(respond)) as (client, turns):
        response = await post(client, editor={"open_file": "a.yaml", "unsaved": []})
        await settle(turns)
    events = parse(response.text)

    assert response.headers["content-type"].startswith("text/event-stream")
    assert kinds(events) == [
        "RUN_STARTED",
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "TOOL_CALL_RESULT",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "RUN_FINISHED",
    ]
    session_id = events[0]["threadId"]
    assert events[-1]["threadId"] == session_id
    assert events[1]["toolCallName"] == "policy_resolve"
    assert events[4]["content"] == "policy_resolve result"
    assert events[6]["delta"] == "saw: policy_resolve result"
    # The user message carries the project as the turn found it.
    prompt = last_prompt(seen[0])
    assert "Files: caps/refund.yaml, policy.yaml" in prompt
    assert "Open file: a.yaml" in prompt
    assert prompt.endswith("<message>\nhi\n</message>")
    (stored,) = await rows(db, AssistantMessage)
    assert str(stored.session_id) == session_id
    # The instructions go with every request, never into the history.
    assert all(m.get("instructions") is None for m in stored.content)
    assert await rows(db, AssistantTurnLock) == []
    (usage,) = await rows(db, AssistantUsage)
    assert (usage.org_id, usage.user_id) == (ORG, SUB)
    assert usage.input_tokens > 0


async def test_when_a_session_goes_on_then_the_model_gets_its_history(
    settings, mcp, key
):
    seen: list[list[ModelMessage]] = []
    model = scripted(recording(seen, lambda m: m))

    async with platform(settings, mcp, key, model) as (client, turns):
        first = await turn(client, turns, message="one")
        await turn(client, turns, session_id=first[0]["threadId"], message="two")

    assert len(seen[1]) == 3
    assert seen[1][1].parts[0].content == "ok"


async def test_when_a_session_goes_on_then_each_turn_sends_its_session_id(
    settings, mcp, key, monkeypatch
):
    # The real settings are OpenRouter's alone; here every model gets them.
    monkeypatch.setattr(
        runner, "session_settings", lambda _model, sid: {"extra_body": {"sid": sid}}
    )
    seen: list[object] = []

    def respond(messages, info):
        seen.append(info.model_settings["extra_body"])
        return text(messages, info)

    async with platform(settings, mcp, key, scripted(respond)) as (client, turns):
        first = await turn(client, turns, message="one")
        session_id = first[0]["threadId"]
        await turn(client, turns, session_id=session_id, message="two")

    assert seen == [{"sid": session_id}] * 2


async def test_when_turns_run_then_the_instructions_do_not_carry_the_card(
    settings, mcp, key
):
    seen: list[str | None] = []
    model = scripted(recording(seen, lambda m: m[-1].instructions))

    async with platform(settings, mcp, key, model) as (client, turns):
        await turn(client, turns)
        await turn(client, turns)

    # The card goes in the user message: the instructions, cached ahead of
    # it, are the same on every turn.
    (instructions,) = set(seen)
    assert "Project id:" not in instructions


async def test_when_no_model_is_configured_then_503(settings, mcp, key):
    async with platform(settings, mcp, key, None) as (client, _):
        response = await post(client)

    assert response.status_code == 503
    assert response.json() == {"detail": {"code": "disabled"}}


async def test_when_the_token_is_missing_then_401_before_anything(settings, mcp, key):
    async with platform(settings, mcp, key, scripted(text)) as (client, _):
        del client.headers["Authorization"]
        response = await post(client)

    assert response.status_code == 401
    assert mcp.calls == []


async def test_when_the_project_is_not_the_tokens_then_403(settings, mcp, key):
    async with platform(settings, mcp, key, scripted(text)) as (client, _):
        response = await client.post(
            f"/v1/assistant/projects/{OTHER_PROJECT}/turns",
            json={"session_id": None, "message": "hi"},
        )

    assert response.status_code == 403


@pytest.mark.parametrize(
    "body",
    [
        pytest.param({"message": "x" * 8001}, id="message-too-long"),
        pytest.param({"message": ""}, id="message-empty"),
        pytest.param(
            {"editor": {"open_file": None, "unsaved": ["f"] * 51}}, id="unsaved"
        ),
        pytest.param({"session_id": "not-a-uuid"}, id="session-id"),
        pytest.param({"extra": 1}, id="unknown-field"),
    ],
)
async def test_when_the_body_is_invalid_then_422_and_no_lock(
    settings, mcp, key, db, body
):
    async with platform(settings, mcp, key, scripted(text)) as (client, _):
        response = await post(client, **body)

    assert response.status_code == 422
    assert await rows(db, AssistantTurnLock) == []


async def test_when_a_turn_is_running_then_a_second_one_is_409_busy(
    settings, mcp, key, db
):
    # The first turn is held in its run, at the model, past its turn-start
    # reads and its history: the lock covers the whole of it.
    gate = Gate()
    async with platform(settings, mcp, key, scripted(text, gate)) as (client, turns):
        first = asyncio.create_task(post(client))
        await within(gate.reached.wait())
        second = await post(client)
        gate.set()
        await settle(turns)

    assert second.status_code == 409
    assert second.json() == {"detail": {"code": "busy"}}
    assert kinds(parse((await first).text))[-1] == "RUN_FINISHED"


async def test_when_the_session_is_another_users_then_404(settings, mcp, key, db):
    other = await SessionStore(db).open(
        user_id="someone-else",
        project_id=PROJECT,
        session_id=None,
        title="t",
        prompt_version="v",
    )
    async with platform(settings, mcp, key, scripted(text)) as (client, _):
        response = await post(client, session_id=str(other.id))

    assert response.status_code == 404
    assert await rows(db, AssistantTurnLock) == []


async def test_when_mcp_cannot_be_reached_then_502_and_the_lock_is_released(
    settings, mcp, key, db, caplog
):
    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        turns.mcp_url = "http://127.0.0.1:9/mcp"
        response = await post(client)

    assert response.status_code == 502
    (line,) = [
        r.getMessage() for r in caplog.records if "reads failed" in r.getMessage()
    ]
    assert "ConnectError" in line and PROJECT in line
    assert "eyJ" not in caplog.text
    assert await rows(db, AssistantTurnLock) == []
    # Refused before a session was made: no empty chat is left behind.
    assert await rows(db, AssistantSession) == []


async def test_when_the_file_list_is_cut_then_502_and_the_log_says_why(
    settings, mcp, key, db, caplog
):
    mcp.results["policy_list_files"] = FILES[:40] + TRUNCATED_MARKER
    async with platform(settings, mcp, key, scripted(text)) as (client, _):
        response = await post(client)

    assert response.status_code == 502
    (line,) = [
        r.getMessage() for r in caplog.records if "reads failed" in r.getMessage()
    ]
    assert "more policy files" in line
    assert "JSONDecodeError" not in line
    assert await rows(db, AssistantTurnLock) == []


# ——— The stream ———


async def test_when_the_turn_is_silent_then_a_ping_goes_out(
    settings, mcp, key, db, monkeypatch
):
    assert runner.PING_SECONDS == 15
    monkeypatch.setattr(runner, "PING_SECONDS", 0.05)
    gate = asyncio.Event()

    async with platform(settings, mcp, key, scripted(text, gate)) as (client, turns):
        response = asyncio.create_task(post(client))
        # Silent once the turn-start reads are done and its session exists.
        async with asyncio.timeout(TURN_TEST_SECONDS):
            while not await rows(db, AssistantSession):
                await asyncio.sleep(0.01)
        await asyncio.sleep(0.3)
        gate.set()
        response = await response
        await settle(turns)

    assert ": ping\n\n" in response.text
    assert kinds(parse(response.text))[-1] == "RUN_FINISHED"


async def test_when_the_browser_disconnects_then_the_turn_is_stored_and_unlocked(
    settings, mcp, key, db
):
    # The answer after the tool call waits until the reader has gone.
    gate = asyncio.Event()
    model = scripted(tool_then_text, gate, gate_from=1)
    token = AssistantToken(SUB, ORG, (PROJECT,), (), 0, token=key.mint())

    async with platform(settings, mcp, key, model) as (_, turns):
        request = runner.TurnRequest(None, "hi", Editor(None, ()))
        queue = await within(runner.start(turns, token, PROJECT, request))
        result_seen = asyncio.Event()

        async def read() -> None:
            async for chunk in runner.stream(queue):
                if '"TOOL_CALL_RESULT"' in chunk:
                    result_seen.set()

        reader = asyncio.create_task(read())
        await within(result_seen.wait())
        # As Starlette does on a disconnect: the response is cancelled.
        reader.cancel()
        gate.set()
        await settle(turns)

    history = [m for r in await rows(db, AssistantMessage) for m in r.content]
    assert history[-1]["parts"][0]["content"] == "saw: policy_resolve result"
    assert await rows(db, AssistantTurnLock) == []
    assert len(await rows(db, AssistantUsage)) == 1


# ——— How a turn ends ———


async def test_when_the_turn_runs_past_its_deadline_then_timeout_and_the_next_turn_repairs(
    settings, mcp, key, db, monkeypatch
):
    monkeypatch.setattr(runner, "TURN_DEADLINE", runner.TURN_DEADLINE / 150)  # 2 s
    mcp.delays["policy_resolve"] = 10
    seen: list[list[ModelMessage]] = []

    def respond(messages, info):
        seen.append(messages)
        return tool_then_text(messages, info)

    async with platform(settings, mcp, key, scripted(respond)) as (client, turns):
        first = await turn(client, turns)
        monkeypatch.setattr(runner, "TURN_DEADLINE", runner.TURN_DEADLINE * 150)
        mcp.delays.clear()
        await turn(client, turns, session_id=first[0]["threadId"], message="again")

    assert first[-1] == {
        "type": "RUN_ERROR",
        "message": "The answer took too long and was stopped.",
        "code": "timeout",
    }
    # The call the deadline cut has a result before the model sees it again.
    repaired = [
        p
        for m in seen[-1]
        for p in m.parts
        if isinstance(p, ToolReturnPart) and p.tool_call_id == "c1"
    ]
    assert [p.outcome for p in repaired] == ["interrupted"]
    assert await rows(db, AssistantTurnLock) == []


async def test_when_the_history_is_over_budget_then_context_full_and_nothing_stored(
    settings, mcp, key, db
):
    events = await run_turn(replace(settings, context_tokens=1000), mcp, key, text)

    assert kinds(events) == ["RUN_STARTED", "RUN_ERROR"]
    assert events[-1]["code"] == "context_full"
    assert events[-1]["message"] == "This conversation is full; start a new chat."
    assert await rows(db, AssistantMessage) == []
    assert await rows(db, AssistantTurnLock) == []


async def test_when_a_tool_result_fills_the_context_then_context_full_and_the_turn_is_stored(
    settings, mcp, key, db
):
    mcp.results["policy_resolve"] = "y" * 40_000
    # Room for the prefix and the message, not for the tool result.
    small = replace(settings, context_tokens=10_000)

    events = await run_turn(small, mcp, key, tool_then_text)

    assert events[-1]["code"] == "context_full"
    assert "TOOL_CALL_RESULT" in kinds(events)
    assert len(await rows(db, AssistantMessage)) == 1


def fail(_messages, _info):
    raise ModelHTTPError(500, "m", body="down")


def request_timeout(_messages, _info):
    raise ModelRequestTimeout("m", 120)


def window_exceeded(_messages, _info):
    raise ModelContextWindowExceededError("m", "prompt is too long")


def never_stop(_messages, _info):
    return ModelResponse(
        parts=[ToolCallPart("policy_list_files", {"project_id": PROJECT})]
    )


@pytest.mark.parametrize(
    ("respond", "code"),
    [
        (fail, "provider"),
        (never_stop, "limit_reached"),
        (window_exceeded, "context_full"),
        (request_timeout, "timeout"),
    ],
)
async def test_when_the_run_fails_then_run_error_names_why(
    settings, mcp, key, respond, code, caplog
):
    events = await run_turn(settings, mcp, key, respond)

    assert events[-1]["type"] == "RUN_ERROR"
    assert events[-1]["code"] == code
    # Logged once, with which turn, whose and why.
    (line,) = [r.getMessage() for r in caplog.records if " ended: " in r.getMessage()]
    assert code in line and SUB in line and PROJECT in line
    assert events[0]["runId"] in line


async def test_when_the_first_request_fails_then_the_session_does_not_grow(
    settings, mcp, key, db
):
    events = await run_turn(settings, mcp, key, window_exceeded)

    assert events[-1]["code"] == "context_full"
    assert await rows(db, AssistantMessage) == []
    assert await rows(db, AssistantUsage) == []


# ——— Turn-start reads ———


async def test_when_the_token_may_apply_then_the_card_says_this_turn_may_write(
    settings, mcp, key
):
    seen: list[str] = []
    model = scripted(recording(seen, last_prompt))

    async with platform(settings, mcp, key, model) as (client, turns):
        client.headers["Authorization"] = (
            f"Bearer {key.mint(scope='policy:read policy:apply')}"
        )
        await turn(client, turns)
        client.headers["Authorization"] = f"Bearer {key.mint()}"
        await turn(client, turns)

    assert "This turn may write: yes" in seen[0]
    assert "This turn may write: no" in seen[1]


async def test_when_a_turn_runs_then_the_card_names_the_turns_project_id(
    settings, mcp, key
):
    seen: list[str] = []
    model = scripted(recording(seen, last_prompt))

    async with platform(settings, mcp, key, model) as (client, turns):
        await turn(client, turns)

    assert f"<project>\nProject id: {PROJECT}\n" in seen[0]


async def test_when_turns_run_then_the_reference_is_read_once_and_given_as_instructions(
    settings, mcp, key
):
    seen: list[str | None] = []
    model = scripted(recording(seen, lambda m: m[-1].instructions))

    async with platform(settings, mcp, key, model) as (client, turns):
        await turn(client, turns)
        await turn(client, turns)
        bearer = client.headers["Authorization"]

    reads = sorted(
        json.dumps(c.arguments) for c in mcp.calls if c.tool == "policy_reference"
    )
    assert reads == sorted(
        [
            "{}",
            '{"section": "policy-store"}',
            '{"section": "writing-conditions"}',
            '{"section": "yaml-shape"}',
        ]
    )
    assert all(s is not None and "policy_reference result" in s for s in seen)
    # Every read goes out with the user's own token.
    assert {c.authorization for c in mcp.calls} == {bearer}


async def test_when_the_reference_cannot_be_read_then_502_and_the_next_turn_reads_it(
    settings, mcp, key
):
    mcp.refusal = "down"
    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        refused = await post(client)
        mcp.refusal = None
        accepted = await post(client)
        await settle(turns)

    assert refused.status_code == 502
    assert accepted.status_code == 200
    assert turns.reference is not None


async def test_when_a_change_was_applied_earlier_then_the_card_names_it(
    settings, mcp, key, db
):
    store = SessionStore(db)
    session = await store.open(
        user_id=SUB, project_id=PROJECT, session_id=None, title="t", prompt_version="v"
    )
    change = {
        "change_id": "chg_1",
        "summary": "lower the cap",
        "files": [
            {"name": "caps/refund.yaml", "before_hash": "h0", "after_hash": "h1"}
        ],
        "checks": [{"id": "yaml", "status": "pass"}],
    }
    await store.append_event(
        session, {"type": "CUSTOM", "name": "change", "value": change}
    )
    seen: list[str] = []

    await run_turn(
        settings, mcp, key, recording(seen, last_prompt), session_id=str(session.id)
    )

    assert "Change: chg_1" in seen[0]
    assert "caps/refund.yaml: h0" in seen[0]


async def test_when_the_server_stops_mid_turn_then_the_turn_is_stored_and_unlocked(
    settings, mcp, key, db
):
    # The answer after the tool call never comes: the app's shutdown cancels
    # the turn while that request waits.
    gate = Gate()
    model = scripted(tool_then_text, gate, gate_from=1)

    async with platform(settings, mcp, key, model) as (client, turns):
        response = asyncio.create_task(post(client))
        await within(gate.reached.wait())
        running = list(turns.running)
    # Leaving the block ran the app's shutdown.
    response.cancel()

    assert running and all(t.cancelled() for t in running)
    history = [m for r in await rows(db, AssistantMessage) for m in r.content]
    stored = [
        (p["part_kind"], p.get("tool_call_id")) for m in history for p in m["parts"]
    ]
    assert ("tool-call", "c1") in stored
    assert ("tool-return", "c1") in stored
    assert await rows(db, AssistantTurnLock) == []


async def test_when_a_stop_lands_while_the_turn_is_stored_then_the_store_finishes(
    settings, mcp, key, db
):
    entered = asyncio.Event()

    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        original = turns.store.append_messages

        async def slow_append(*args, **kwargs):
            entered.set()
            await asyncio.sleep(0.5)
            return await original(*args, **kwargs)

        turns.store.append_messages = slow_append
        response = asyncio.create_task(post(client))
        await within(entered.wait())
        running = list(turns.running)
        for task in running:
            task.cancel()
        # The turn itself waited for its store: nothing else is awaited.
        await settle(turns)
        response.cancel()

    assert len(await rows(db, AssistantMessage)) == 1
    assert len(await rows(db, AssistantUsage)) == 1
    # The cancel was held, then raised: the turn ended cancelled.
    assert running and all(t.cancelled() for t in running)


def test_shutdown_happy_path():
    # Streams cut, then turns stored and unlocked, inside Docker's 10 s.
    assert GRACEFUL_SECONDS + SHUTDOWN_SECONDS < 10
    # A turn's store finishes inside the shutdown's wait.
    assert runner.STORE_SECONDS < SHUTDOWN_SECONDS


async def test_when_the_request_is_cancelled_before_the_stream_then_the_turn_still_runs(
    settings, mcp, key, db
):
    mcp.delays["policy_list_files"] = 0.5

    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        request = asyncio.create_task(post(client))
        async with asyncio.timeout(TURN_TEST_SECONDS):
            while not mcp.calls:
                await asyncio.sleep(0.01)
        # The browser leaves during the turn-start reads.
        request.cancel()
        await settle(turns)

    assert len(await rows(db, AssistantMessage)) == 1
    assert await rows(db, AssistantTurnLock) == []


async def test_when_the_turn_start_reads_outlast_the_deadline_then_timeout_before_the_model(
    settings, mcp, key, monkeypatch
):
    # The deadline counts from when the lock was taken, reads included.
    monkeypatch.setattr(runner, "TURN_DEADLINE", runner.TURN_DEADLINE / 300)  # 1 s
    mcp.delays["policy_list_files"] = 1.5
    seen: list[object] = []

    events = await run_turn(settings, mcp, key, recording(seen, last_prompt))

    assert events[-1]["code"] == "timeout"
    assert seen == []


async def test_when_a_turn_ends_then_its_messages_are_stored_before_its_usage(
    settings, mcp, key
):
    order: list[str] = []

    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        store = turns.store
        for name in ("append_messages", "record_usage"):
            original = getattr(store, name)

            async def logged(*args, _name=name, _original=original, **kwargs):
                order.append(_name)
                return await _original(*args, **kwargs)

            setattr(store, name, logged)
        await turn(client, turns)

    assert order == ["append_messages", "record_usage"]


async def test_when_the_server_stops_during_the_turn_start_reads_then_the_request_ends(
    settings, mcp, key
):
    mcp.delays["policy_list_files"] = 5

    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        request = asyncio.create_task(post(client))
        async with asyncio.timeout(TURN_TEST_SECONDS):
            while not mcp.calls:
                await asyncio.sleep(0.01)
        for task in list(turns.running):
            task.cancel()
        # The request waiting on the turn is released, not left hanging.
        done, _ = await asyncio.wait([request], timeout=3)
        request.cancel()

    assert done == {request}


async def test_when_the_browser_closes_the_stream_then_the_turn_runs_on(
    settings, mcp, key, db, monkeypatch
):
    # Over a real server, so the response is cancelled the way a closed tab
    # cancels it. The answer after the tool call waits until the stream is
    # gone.
    gate = asyncio.Event()
    closed = asyncio.Event()
    stream = runner.stream

    async def watched(queue):
        try:
            async for chunk in stream(queue):
                yield chunk
        finally:
            closed.set()

    monkeypatch.setattr(runner, "stream", watched)
    app = create_app(
        replace(settings, mcp_url=mcp.url),
        model=scripted(tool_then_text, gate, gate_from=1),
    )
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning")
    )
    serving = asyncio.create_task(server.serve())
    async with asyncio.timeout(10):
        while not server.started:
            # A server that failed to start ends its task: fail, don't wait.
            assert not serving.done(), "uvicorn did not start"
            await asyncio.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    app.state.verifier = verifier(settings, key)
    turns = app.state.turns
    try:
        async with (
            asyncio.timeout(TURN_TEST_SECONDS),
            httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as client,
        ):
            async with client.stream(
                "POST",
                TURNS,
                json={"session_id": None, "message": "hi"},
                headers={"Authorization": f"Bearer {key.mint()}"},
            ) as response:
                async for line in response.aiter_lines():
                    if '"TOOL_CALL_RESULT"' in line:
                        break
        # The server has seen the close and ended the response.
        await asyncio.wait_for(closed.wait(), 5)
        gate.set()
        await settle(turns)
    finally:
        server.should_exit = True
        await within(serving)

    history = [m for r in await rows(db, AssistantMessage) for m in r.content]
    assert history[-1]["parts"][0]["content"] == "saw: policy_resolve result"
    assert await rows(db, AssistantTurnLock) == []


async def prefix_after_a_turn(settings, mcp, key) -> tuple[int, str]:
    async with platform(settings, mcp, key, scripted(text)) as (client, turns):
        await turn(client, turns)
        assert turns.reference is not None
        return turns.prefix_tokens, turns.reference


async def test_prefix_tokens_happy_path(settings, mcp, key):
    prefix, reference = await prefix_after_a_turn(settings, mcp, key)

    offered = [
        {
            "name": t["name"],
            "description": t["description"],
            "parameters": t["inputSchema"],
        }
        for t in snapshot_tools()
    ]
    assert prefix >= estimate_tokens(INSTRUCTIONS + reference + json.dumps(offered))


async def test_when_a_tool_joins_the_allowlist_then_the_prefix_grows(
    settings, mcp, key, monkeypatch
):
    before, _ = await prefix_after_a_turn(settings, mcp, key)
    monkeypatch.setattr(
        agent_module, "ALLOWLIST", agent_module.ALLOWLIST | {"projects_list"}
    )

    after, _ = await prefix_after_a_turn(settings, mcp, key)

    assert after > before


async def test_when_a_turn_ends_then_its_messages_are_stored_before_the_stream_ends(
    settings, mcp, key, db
):
    token = AssistantToken(SUB, ORG, (PROJECT,), (), 0, token=key.mint())
    stored_at_end: list[int] = []

    async with platform(settings, mcp, key, scripted(text)) as (_, turns):
        original = turns.store.append_messages

        async def slow_append(*args, **kwargs):
            await asyncio.sleep(0.3)
            return await original(*args, **kwargs)

        turns.store.append_messages = slow_append
        request = runner.TurnRequest(None, "hi", Editor(None, ()))
        async with asyncio.timeout(TURN_TEST_SECONDS):
            queue = await runner.start(turns, token, PROJECT, request)
            async for chunk in runner.stream(queue):
                if '"RUN_FINISHED"' in chunk:
                    stored_at_end.append(len(await rows(db, AssistantMessage)))
        await settle(turns)

    assert stored_at_end == [1]
