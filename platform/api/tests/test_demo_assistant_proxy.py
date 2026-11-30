"""Demo-mode forwarding of ``/v1/assistant/*`` to the policy assistant.

Pins roadmap gates G1 (the route exists only in demo mode) and G2 (a turn is
streamed, never buffered), plus the header, body-cap and refusal rules that
mirror the prod nginx block.
"""

from __future__ import annotations

import threading
from collections.abc import AsyncIterator, Callable, Iterator

import anyio
import httpx
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from starlette.routing import Route
from starlette.types import Message

from hexgate_api.core.spa import mount_spa
from hexgate_api.demo import (
    ASSISTANT_ROUTE,
    MAX_BODY_BYTES,
    TOO_LARGE_CODE,
    UNREACHABLE_CODE,
    AssistantProxy,
    assistant_upstream,
    enable_demo,
)
from hexgate_api.main import create_app

FIRST_EVENT = b'data: {"type":"RUN_STARTED"}\n\n'
LAST_EVENT = b'data: {"type":"RUN_FINISHED"}\n\n'
UPSTREAM_ENV = "HEXGATE_ASSISTANT_UPSTREAM"
DEFAULT_UPSTREAM = "http://127.0.0.1:8090"
UPSTREAM = "http://assistant.test"
TURNS = "/v1/assistant/projects/p1/turns"
HEALTH = "/v1/assistant/health"
SPA_ROUTE = "/{full_path:path}"
HEALTH_BODY = {"status": "ok"}
NOT_FOUND_BODY = {"detail": "Not Found"}
EVENT_STREAM = "text/event-stream"
WAIT_SECONDS = 5  # bounds every cross-thread wait so a regression fails, not hangs
CHUNK_BYTES = 64 * 1024
OVERSIZED_CHUNKS = 17

Handler = Callable[[httpx.Request], httpx.Response]
ClientFor = Callable[[Handler], TestClient]
BodyFactory = Callable[[], bytes | Iterator[bytes]]


def _built_dist(tmp_path, monkeypatch) -> None:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html><title>app</title>")
    monkeypatch.setenv("HEXGATE_DASHBOARD_DIST", str(dist))


def _demo_app(handler: Handler, tmp_path, monkeypatch) -> FastAPI:
    """A demo app whose assistant is ``handler`` behind httpx.MockTransport."""
    _built_dist(tmp_path, monkeypatch)
    monkeypatch.setenv(UPSTREAM_ENV, UPSTREAM)
    app = FastAPI()
    enable_demo(
        app, assistant_client=httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )
    return app


@pytest.fixture
def client_for(tmp_path, monkeypatch) -> ClientFor:
    return lambda handler: TestClient(_demo_app(handler, tmp_path, monkeypatch))


def _routes_at(app: FastAPI, path: str) -> list[int]:
    return [
        i for i, r in enumerate(app.routes) if isinstance(r, Route) and r.path == path
    ]


def _responding(status_code: int = 200, **kwargs: object) -> Handler:
    return lambda _: httpx.Response(status_code, **kwargs)


def _refusal_body(code: str) -> dict[str, dict[str, str]]:
    return {"detail": {"code": code}}


def _never_called(_: httpx.Request) -> httpx.Response:
    raise AssertionError("the request must not reach the assistant")


def test_when_demo_off_then_assistant_paths_are_not_routed(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.delenv("HEXGATE_DEMO", raising=False)
    app = create_app()
    _built_dist(tmp_path, monkeypatch)
    mount_spa(app)

    assert not _routes_at(app, ASSISTANT_ROUTE)
    client = TestClient(app)
    health = client.get(HEALTH)
    assert health.status_code == 404
    assert health.json() == NOT_FOUND_BODY
    assert not client.post(TURNS, json={"message": "hi"}).is_success


def test_when_demo_on_then_route_precedes_spa(tmp_path, monkeypatch) -> None:
    app = _demo_app(_responding(json=HEALTH_BODY), tmp_path, monkeypatch)

    resp = TestClient(app).get(HEALTH)

    assert resp.status_code == 200
    assert resp.json() == HEALTH_BODY
    assert _routes_at(app, ASSISTANT_ROUTE)[0] < _routes_at(app, SPA_ROUTE)[0]


def test_turn_forwarded_with_authorization_and_body_not_cookie(
    client_for: ClientFor,
) -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(200, json={})

    body = b'{"message":"hi"}'
    client_for(handler).post(
        f"{TURNS}?x=1",
        content=body,
        headers={
            "Authorization": "Bearer t",
            "Content-Type": "application/json",
            "Cookie": "hexgate_session=s",
            "Origin": "http://localhost:8000",
            "X-Dev-User": "u",
        },
    )

    (req,) = seen
    assert str(req.url) == f"{UPSTREAM}{TURNS}?x=1"
    assert req.method == "POST"
    assert req.content == body
    assert req.headers["authorization"] == "Bearer t"
    assert req.headers["content-type"] == "application/json"
    for dropped in ("cookie", "origin", "x-dev-user"):
        assert dropped not in req.headers


def test_stream_first_event_reaches_client_before_upstream_finishes(
    client_for: ClientFor,
) -> None:
    release = threading.Event()
    finished = threading.Event()

    async def events() -> AsyncIterator[bytes]:
        yield FIRST_EVENT
        await anyio.to_thread.run_sync(release.wait, WAIT_SECONDS)
        yield LAST_EVENT
        finished.set()

    handler = _responding(
        headers={"content-type": EVENT_STREAM, "cache-control": "no-cache"},
        content=events(),
    )
    with client_for(handler).stream("POST", TURNS, content=b'{"message":"hi"}') as resp:
        chunks = resp.iter_raw()
        assert next(chunks) == FIRST_EVENT
        assert not finished.is_set()  # the upstream is still mid-turn
        release.set()
        assert b"".join(chunks) == LAST_EVENT
    assert resp.headers["content-type"].startswith(EVENT_STREAM)


def test_client_disconnect_closes_upstream(client_for: ClientFor) -> None:
    closed = threading.Event()

    async def events() -> AsyncIterator[bytes]:
        try:
            yield FIRST_EVENT
            await anyio.sleep_forever()
        finally:
            closed.set()

    handler = _responding(headers={"content-type": EVENT_STREAM}, content=events())
    with client_for(handler).stream("POST", TURNS, content=b"{}") as resp:
        assert next(resp.iter_raw()) == FIRST_EVENT

    assert closed.wait(WAIT_SECONDS)


def test_response_headers_filtered(client_for: ClientFor) -> None:
    handler = _responding(
        headers={
            "content-type": EVENT_STREAM,
            "cache-control": "no-cache",
            "x-accel-buffering": "no",
            "set-cookie": "a=b",
        },
        content=FIRST_EVENT,
    )

    resp = client_for(handler).post(TURNS, content=b"{}")

    assert resp.content == FIRST_EVENT
    assert resp.headers["content-type"].startswith(EVENT_STREAM)
    assert resp.headers["cache-control"] == "no-cache"
    for dropped in ("set-cookie", "x-accel-buffering", "content-length"):
        assert dropped not in resp.headers


def test_unreachable_upstream_is_502(client_for: ClientFor) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=req)

    mocked = client_for(handler).post(TURNS, content=b"{}")
    assert mocked.status_code == 502
    assert mocked.json() == _refusal_body(UNREACHABLE_CODE)

    bare = FastAPI()
    bare.add_api_route(
        ASSISTANT_ROUTE,
        AssistantProxy(httpx.AsyncClient(), "http://127.0.0.1:1").forward,
        methods=["GET"],
    )
    real = TestClient(bare).get(HEALTH)
    assert real.status_code == 502
    assert real.json() == _refusal_body(UNREACHABLE_CODE)


def _chunked_oversized_body() -> Iterator[bytes]:
    for _ in range(OVERSIZED_CHUNKS):
        yield b"x" * CHUNK_BYTES


@pytest.mark.parametrize(
    "body",
    [lambda: b"x" * (MAX_BODY_BYTES + 1), _chunked_oversized_body],
    ids=["declared-length", "chunked"],
)
def test_oversized_body_is_413(body: BodyFactory, client_for: ClientFor) -> None:
    resp = client_for(_never_called).post(TURNS, content=body())

    assert resp.status_code == 413
    assert resp.json() == _refusal_body(TOO_LARGE_CODE)


def test_body_at_cap_is_forwarded(client_for: ClientFor) -> None:
    sizes: list[int] = []

    def handler(req: httpx.Request) -> httpx.Response:
        sizes.append(len(req.content))
        return httpx.Response(200, json={})

    resp = client_for(handler).post(TURNS, content=b"x" * MAX_BODY_BYTES)

    assert resp.status_code == 200
    assert sizes == [MAX_BODY_BYTES]


@pytest.mark.parametrize(
    ("status_code", "body", "headers"),
    [
        (401, {"detail": "Unauthorized"}, {"www-authenticate": "Bearer"}),
        (409, _refusal_body("busy"), {}),
        (503, _refusal_body("disabled"), {}),
        (422, {"detail": [{"loc": ["body", "message"], "msg": "too long"}]}, {}),
    ],
)
def test_upstream_refusals_pass_through(
    status_code: int, body: object, headers: dict[str, str], client_for: ClientFor
) -> None:
    handler = _responding(status_code, json=body, headers=headers)

    resp = client_for(handler).post(TURNS, content=b"{}")

    assert resp.status_code == status_code
    assert resp.json() == body
    for name, value in headers.items():
        assert resp.headers[name] == value


async def test_dot_segments_cannot_leave_assistant_prefix() -> None:
    raw_path = b"/v1/assistant/../../x"

    async def receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": raw_path.decode(),
            "raw_path": raw_path,
            "query_string": b"",
            "headers": [],
        },
        receive,
    )
    proxy = AssistantProxy(
        httpx.AsyncClient(transport=httpx.MockTransport(_never_called)), UPSTREAM
    )

    resp = await proxy.forward(request)

    assert resp.status_code == 404


async def test_client_leaving_mid_upload_is_not_forwarded() -> None:
    messages = iter(
        [
            {"type": "http.request", "body": b"{", "more_body": True},
            {"type": "http.disconnect"},
        ]
    )

    async def receive() -> Message:
        return next(messages)

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": TURNS,
            "raw_path": TURNS.encode(),
            "query_string": b"",
            "headers": [],
        },
        receive,
    )
    proxy = AssistantProxy(
        httpx.AsyncClient(transport=httpx.MockTransport(_never_called)), UPSTREAM
    )

    resp = await proxy.forward(request)

    assert resp.status_code == 400


def test_assistant_upstream_env(monkeypatch) -> None:
    monkeypatch.delenv(UPSTREAM_ENV, raising=False)
    assert assistant_upstream() == DEFAULT_UPSTREAM
    monkeypatch.setenv(UPSTREAM_ENV, "   ")
    assert assistant_upstream() == DEFAULT_UPSTREAM
    monkeypatch.setenv(UPSTREAM_ENV, "http://h:1/")
    assert assistant_upstream() == "http://h:1"
