"""Tests for the serve-mode → HexgateContext scope handoff.

After Phase 3.5, serve.py owns only the WebSocket plumbing: it parses
``user_attenuation`` metadata into a :class:`hexgate.runtime.HexgateContext`, wraps
the agent invocation in ``async with HexgateContext(...)``, and lets the runtime
attenuate lazily. These tests cover the parsing helper and the
end-to-end handler shape (with stream_agent monkeypatched out).
"""

from __future__ import annotations

from typing import Any

import pytest
from rich.console import Console

from hexgate.cli import serve
from hexgate.cli.serve import ServeContext, _context_from_payload
from hexgate.cli.state import ChatState
from hexgate.runtime import HexgateContext, get_current_context

# ---------------------------------------------------------------------------
# _context_from_payload — happy / malformed
# ---------------------------------------------------------------------------


def test_context_from_payload_returns_user_with_all_fields() -> None:
    """A complete payload yields a fully-populated HexgateContext."""
    context = _context_from_payload(
        {
            "user": "alice",
            "role": "billing",
            "session_id": "sess_abc",
            "ttl_seconds": 300,
        }
    )
    assert context is not None
    assert context.user_id == "alice"
    assert context.user_roles == ["billing"]
    assert context.session_id == "sess_abc"
    assert context.ttl_seconds == 300


def test_context_from_payload_maps_roles_list() -> None:
    """A ``roles`` list is carried verbatim — every entry is enforced."""
    context = _context_from_payload({"user": "alice", "roles": ["billing", "support"]})
    assert context is not None
    assert context.user_roles == ["billing", "support"]


def test_context_from_payload_maps_legacy_single_role() -> None:
    """The legacy singular ``role`` wire key maps to a one-element list."""
    context = _context_from_payload({"user": "alice", "role": "billing"})
    assert context is not None
    assert context.user_roles == ["billing"]


def test_context_from_payload_no_role_yields_empty_roles() -> None:
    """Neither ``roles`` nor ``role`` present → empty list (falls back to default)."""
    context = _context_from_payload({"user": "bob"})
    assert context is not None
    assert context.user_roles == []


def test_context_from_payload_returns_user_with_just_user_id() -> None:
    """Minimal ``{"user": ...}`` is enough."""
    context = _context_from_payload({"user": "bob"})
    assert context is not None
    assert context.user_id == "bob"
    assert context.user_roles == []


def test_context_from_payload_returns_none_for_empty_dict() -> None:
    """An empty dict means no user requested → no scope."""
    assert _context_from_payload({}) is None


def test_context_from_payload_returns_none_for_missing_user_key() -> None:
    """Without a ``user`` key the payload doesn't drive a scope."""
    assert _context_from_payload({"scope": ["read"]}) is None


def test_context_from_payload_returns_none_for_non_dict() -> None:
    """Lists / strings / Nones all yield no HexgateContext."""
    assert _context_from_payload(None) is None
    assert _context_from_payload("alice") is None
    assert _context_from_payload(["alice"]) is None


def test_context_from_payload_returns_none_on_invalid_shape() -> None:
    """A payload with the wrong type for ttl trips Pydantic validation."""
    assert (
        _context_from_payload({"user": "alice", "ttl_seconds": "not-a-number"}) is None
    )


# ---------------------------------------------------------------------------
# _handle_message wraps the agent invocation in the HexgateContext scope
# ---------------------------------------------------------------------------


class _FakeWebSocket:
    """Minimal ws stub recording every outbound frame."""

    def __init__(self) -> None:
        self.sent: list[str] = []

    async def send(self, frame: str) -> None:
        self.sent.append(frame)


class _FakeRuntime:
    """Runtime stand-in — what `_handle_message` reads off ``context.runtime``.

    Records the ``(input, ctx, query)`` the serve loop threads into the
    framework streaming seam. Post-refactor, serve's job is to parse
    ``user_attenuation`` and hand the resulting context to the seam; opening
    the HexgateContext scope is each framework closure's own responsibility.
    """

    def __init__(self) -> None:
        self.agent_name = "fake-agent"
        self.agent = object()
        self.handler = object()
        self.received: dict[str, Any] = {}

    async def astream_normalized(self, agent_input: object, ctx: object, query: str):
        self.received["input"] = agent_input
        self.received["ctx"] = ctx
        self.received["query"] = query
        if False:
            yield None  # pragma: no cover — empty async generator


@pytest.mark.asyncio
async def test_handle_message_chat_threads_attenuation_context_to_seam(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A chat payload with ``user_attenuation`` reaches the seam as a parsed context."""
    runtime = _FakeRuntime()
    context = ServeContext(runtime=runtime, state=ChatState(), api_key="")
    ws = _FakeWebSocket()

    await serve._handle_message(
        context,
        ws,
        {
            "type": "chat",
            "message": "refund 30",
            "user_attenuation": {
                "user": "alice",
                "role": "billing",
            },
        },
    )

    ctx: HexgateContext | None = runtime.received["ctx"]
    assert ctx is not None
    assert ctx.user_id == "alice"
    assert ctx.user_roles == ["billing"]
    # The user's message is threaded as the query for the run-start event.
    assert runtime.received["query"] == "refund 30"
    # serve itself never opens a scope now — it stays clean.
    assert get_current_context() is None


@pytest.mark.asyncio
async def test_handle_message_chat_without_attenuation_passes_none_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Messages without ``user_attenuation`` reach the seam with ``ctx=None``."""
    runtime = _FakeRuntime()
    context = ServeContext(runtime=runtime, state=ChatState(), api_key="")
    ws = _FakeWebSocket()

    await serve._handle_message(context, ws, {"type": "chat", "message": "hello"})

    assert runtime.received["ctx"] is None


@pytest.mark.asyncio
async def test_handle_message_malformed_attenuation_passes_none_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A malformed ``user_attenuation`` payload still runs the turn with ``ctx=None``."""
    runtime = _FakeRuntime()
    context = ServeContext(runtime=runtime, state=ChatState(), api_key="")
    ws = _FakeWebSocket()

    await serve._handle_message(
        context,
        ws,
        {
            "type": "chat",
            "message": "hello",
            "user_attenuation": "not-a-dict",  # ignored → ctx None
        },
    )

    assert runtime.received["ctx"] is None


# ---------------------------------------------------------------------------
# Phase 6 — bearer-subprotocol WS handshake
# ---------------------------------------------------------------------------


class _FakeWsForLoop:
    """``async with`` stand-in matching what ``connect()`` returns."""

    def __init__(self, subprotocol: str | None = "hexgate.v1") -> None:
        self.subprotocol = subprotocol
        self.sent: list[str] = []

    async def __aenter__(self) -> "_FakeWsForLoop":
        return self

    async def __aexit__(self, *args: Any) -> None:
        return None

    async def send(self, frame: str) -> None:
        self.sent.append(frame)

    def __aiter__(self):
        async def _empty():
            if False:
                yield None  # pragma: no cover

        return _empty()


@pytest.mark.asyncio
async def test_serve_loop_offers_bearer_and_marker_subprotocols(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``_serve_loop`` connects with ``bearer.<key>`` + ``hexgate.v1``.

    Pins the Phase 6 WS auth contract: the CLI offers the bearer in
    ``Sec-WebSocket-Protocol`` (the only way to authenticate a WS
    handshake from a browser; we match the contract from native
    Python for consistency). Without the bearer subprotocol the
    server closes with 4401 before accept.

    Real biscuit tokens end with ``=`` padding, which the RFC 7230
    token grammar (inherited by WebSocket subprotocols) forbids. The
    CLI percent-encodes the envelope before placing it in the
    subprotocol value — exercised here with a key containing ``=``.
    """
    captured: dict[str, Any] = {}

    def fake_connect(url: str, **kwargs: Any) -> _FakeWsForLoop:
        captured["url"] = url
        captured["subprotocols"] = kwargs.get("subprotocols")
        captured["ping_interval"] = kwargs.get("ping_interval")
        return _FakeWsForLoop(subprotocol="hexgate.v1")

    monkeypatch.setattr(serve, "connect", fake_connect)

    # Realistic shape: includes the ``=`` padding biscuit emits.
    api_key = "fty_live_acme_AbCdEf123-_=="
    context = ServeContext(
        runtime=_FakeRuntime(),
        state=ChatState(),
        api_key=api_key,
    )
    await serve._serve_loop(context, "ws://test/v1/serve", Console())

    assert captured["url"] == "ws://test/v1/serve"
    # The bearer subprotocol carries the percent-encoded envelope:
    # ``=`` → ``%3D`` (the only non-token char in URL-safe base64).
    assert captured["subprotocols"] == [
        "bearer.fty_live_acme_AbCdEf123-_%3D%3D",
        "hexgate.v1",
    ]
    # No ``=`` survives into the wire format — sanity check for
    # anyone inspecting the subprotocol grammar.
    assert "=" not in captured["subprotocols"][0]
    assert captured["ping_interval"] == serve.PING_INTERVAL


@pytest.mark.asyncio
async def test_serve_loop_aborts_when_marker_not_echoed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Server didn't negotiate ``hexgate.v1`` → HexgateError before any send.

    Defense against accidentally talking to a pre-Phase-6 server that
    silently ignores the unknown ``bearer.`` subprotocol and accepts
    the handshake without honoring the auth contract. Without this
    check the CLI would happily relay chats with no auth at all.
    """

    def fake_connect(url: str, **kwargs: Any) -> _FakeWsForLoop:
        return _FakeWsForLoop(subprotocol=None)  # no marker echoed

    monkeypatch.setattr(serve, "connect", fake_connect)

    context = ServeContext(
        runtime=_FakeRuntime(),
        state=ChatState(),
        api_key="fty_live_acme_secret",
    )

    with pytest.raises(serve.HexgateError, match="hexgate.v1"):
        await serve._serve_loop(context, "ws://test/v1/serve", Console())


# ---------------------------------------------------------------------------
# Phase 7 step 2 — uvicorn-style spec loading + auto-register
# ---------------------------------------------------------------------------


from hexgate.cli._common import (  # noqa: E402  — section-scoped import keeps phase-7 tests visually grouped
    build_runtime_from_local_agent,
    load_spec,
)
from hexgate.manifest.models import AgentFramework  # noqa: E402  — section-scoped


def test_load_spec_resolves_module_attr_form() -> None:
    """``module:attr`` round-trips through importlib + getattr.

    Pins the uvicorn-style contract: the spec is the user-facing shape
    for ``hexgate register --agent ...`` AND ``hexgate serve ...``;
    both subcommands share this helper.
    """
    # The serve module itself is a convenient real target — it has
    # a ``main`` attribute we can pin to. No setup required.
    loaded = load_spec("hexgate.cli.serve:main")
    assert loaded is serve.main


def test_load_spec_rejects_bad_format() -> None:
    """A spec without a colon → ValueError naming the expected form."""
    with pytest.raises(ValueError, match="module.path:attr"):
        load_spec("no_colon_here")


def test_load_spec_rejects_missing_attribute() -> None:
    """Valid module but unknown attr → AttributeError."""
    with pytest.raises(AttributeError, match="no attribute"):
        load_spec("hexgate.cli.serve:does_not_exist")


def _stub_settings() -> object:
    """A minimal Settings stand-in. Only .model is touched by
    build_runtime_from_local_agent for the AgentRuntime envelope."""

    class _S:
        model = "gpt-4o-mini"
        search_engine = "test"

    return _S()


@pytest.fixture
def _patched_runtime_deps(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Stub out the network + tracing calls in build_runtime_from_local_agent.

    Records what got passed to post_manifest, get_agent, and
    enforce_policy so each test can assert on the relevant slice.
    """
    captured: dict[str, Any] = {}

    def fake_create_manifest(
        agent_obj: Any,
        *,
        description: str | None = None,
        attributes_schema: Any = None,
    ):
        captured["create_manifest_called_with"] = agent_obj
        captured["description"] = description
        captured["attributes_schema"] = attributes_schema
        # Framework drives dispatch in build_runtime_from_local_agent; default
        # to the native path, tests override via ``captured["framework"]``.
        framework = captured.get("framework", AgentFramework.HEXGATE)
        return type(
            "FakeManifest", (), {"name": "customer_bot", "framework": framework}
        )()

    def fake_post_manifest(manifest: Any, *, timeout: float = 5.0) -> dict:
        captured["posted_manifest"] = manifest
        return captured.get("post_response", {"created": True, "version": 1})

    class _FakeClient:
        def __init__(self, _config: Any) -> None:
            pass

        def get_agent(self, name: str):
            captured["get_agent_name"] = name
            return (
                # Minimal payload with a parseable policy_yaml. The
                # roles map gives load_policy_set_from_dict something
                # to chew on without needing real role inheritance.
                # No bundle_* fields → decode_and_verify_platform_bundle
                # returns None, so the pydantic engine path applies.
                {
                    "policy_yaml": (
                        "version: 1\nroles:\n  default:\n    "
                        "default_policy:\n      mode: allow\n"
                    )
                },
                "etag-abc",
            )

        def public_key_bytes(self) -> bytes:
            # Never consulted on the bundle-less path (the payload above
            # omits the bundle fields, so decode_and_verify_platform_bundle
            # returns before touching this key). 32 zero bytes are enough
            # to satisfy the type contract.
            return b"\x00" * 32

    def fake_enforce_policy(agent_obj: Any, policy: Any, **kw: Any):
        captured["enforced_agent"] = agent_obj
        captured["enforced_policy"] = policy
        captured["enforce_kwargs"] = kw
        return agent_obj

    def fake_get_handler(**kw: Any) -> object:
        return object()

    monkeypatch.setattr("hexgate.manifest.create_manifest", fake_create_manifest)
    monkeypatch.setattr(
        "hexgate.cli.register.register.post_manifest", fake_post_manifest
    )
    monkeypatch.setattr("hexgate.cloud.client.HexgateClient", _FakeClient)

    class _FakeConfig:
        @classmethod
        def from_env(cls, **kw: Any) -> "_FakeConfig":
            return cls()

        base_url = "http://test"
        api_key = "fty_live_test_secret"
        project_id = "proj-1"
        public_key = None

    monkeypatch.setattr("hexgate.cloud.client.HexgateConfig", _FakeConfig)
    monkeypatch.setattr("hexgate.agents.factory.enforce_policy", fake_enforce_policy)
    monkeypatch.setattr(
        "hexgate.tracing.langfuse.get_langfuse_handler", fake_get_handler
    )
    monkeypatch.setenv("HEXGATE_API_KEY", "fty_live_test_secret")
    return captured


def test_build_runtime_auto_registers_on_first_run(
    _patched_runtime_deps: dict[str, Any],
) -> None:
    """``auto_register=True`` POSTs the manifest before fetching policy.

    Auto-register is the dev-loop convenience — first time a Python
    file is served, it lands on the platform automatically. The
    response's ``created`` flag distinguishes first-create from
    no-op idempotent re-register.
    """
    captured = _patched_runtime_deps
    captured["post_response"] = {"created": True, "version": 1}

    runtime = build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description="hello",
        approval_handler=None,
        auto_register=True,
        console=Console(),
    )

    # Manifest got built from the agent object.
    assert "create_manifest_called_with" in captured
    assert captured["description"] == "hello"
    # POST fired.
    assert captured["posted_manifest"].name == "customer_bot"
    # Fetched the same name back.
    assert captured["get_agent_name"] == "customer_bot"
    # Runtime envelope carries the resolved name + the enforced agent.
    assert runtime.agent_name == "customer_bot"
    assert runtime.agent_source == "hexgate"


def test_build_runtime_skips_auto_register_when_disabled(
    _patched_runtime_deps: dict[str, Any],
) -> None:
    """``auto_register=False`` doesn't POST — only fetches the existing one.

    The CI / deliberate-deployment shape: registration is a separate
    step, serve should fail loud if the agent isn't already on the
    platform rather than silently registering.
    """
    captured = _patched_runtime_deps

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=False,
        console=Console(),
    )

    assert "posted_manifest" not in captured  # POST was skipped
    assert captured["get_agent_name"] == "customer_bot"  # still fetched existing


def test_build_runtime_threads_subagents_force_into_register_tree(
    _patched_runtime_deps: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``--register-subagents-force`` reaches ``register_tree(force=True)``.

    Serve needs a force counterpart to `hexgate register --force` so an operator
    with a legitimately name-colliding tree can still start the server.
    """
    captured = _patched_runtime_deps

    def fake_register_tree(agent, **kwargs: Any) -> dict:
        captured["register_tree_kwargs"] = kwargs
        return {"created": True, "version": 1}

    monkeypatch.setattr(
        "hexgate.cli.register.register.register_tree", fake_register_tree
    )

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=True,
        auto_register_subagents=True,
        auto_register_subagents_force=True,
        console=Console(),
    )

    assert captured["register_tree_kwargs"]["force"] is True


def test_build_runtime_applies_fetched_policy_to_local_agent(
    _patched_runtime_deps: dict[str, Any],
) -> None:
    """The policy used at runtime is the one fetched from the cloud,
    not anything baked into the local agent object.

    Pins the Phase 7 contract: local code = source of truth for tools;
    cloud = source of truth for policy. An operator's edit in the
    dashboard's /policies viewer takes effect on next serve start
    (and also at the next chat turn via ETag refresh).
    """
    captured = _patched_runtime_deps
    user_agent = object()

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=user_agent,
        description=None,
        approval_handler=None,
        auto_register=True,
        console=Console(),
    )

    # enforce_policy was called with the LOCAL agent + the CLOUD policy.
    assert captured["enforced_agent"] is user_agent
    # The fetched policy_yaml had the ``default`` role declared.
    assert "default" in captured["enforced_policy"].roles


def test_build_runtime_attaches_platform_policy_source_for_per_turn_refresh(
    _patched_runtime_deps: dict[str, Any],
) -> None:
    """Regression: serve must attach a PolicySource so dashboard edits land
    at the next chat turn, not only at the next ``hexgate serve`` restart.

    The previous implementation parsed ``policy_yaml`` straight into a
    PolicySet and called ``enforce_policy(agent, policy, approval_handler=...)``
    with no ``source=`` kwarg, leaving the binding's source as ``None``
    and the per-turn ``refresh_policy()`` a no-op. The canonical helper
    ``platform_policy_from_payload`` returns both the engine AND a
    pre-seeded :class:`PlatformPolicySource` — wiring the source through
    is the difference between "policy reloads on next turn" and "policy
    only reloads on serve restart".
    """
    from hexgate.security.source import PlatformPolicySource

    captured = _patched_runtime_deps

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=True,
        console=Console(),
    )

    kwargs = captured["enforce_kwargs"]
    assert "source" in kwargs, (
        "enforce_policy must be called with source= so per-turn refresh works"
    )
    assert isinstance(kwargs["source"], PlatformPolicySource), (
        f"expected PlatformPolicySource, got {type(kwargs['source']).__name__}"
    )


# ---------------------------------------------------------------------------
# Framework dispatch — serve builds the right runtime per manifest.framework
# ---------------------------------------------------------------------------


def test_build_runtime_native_binds_streaming_seam(
    _patched_runtime_deps: dict[str, Any],
) -> None:
    """The native (hexgate) path binds an ``astream_normalized`` seam.

    serve streams exclusively through this seam, so a runtime built
    without one would raise at the first chat turn.
    """
    runtime = build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=False,
        console=Console(),
    )
    assert runtime.astream_normalized is not None


def test_build_runtime_openai_uses_runner_and_skips_enforce(
    _patched_runtime_deps: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An OpenAI agent builds a HexgateRunner and binds the OpenAI seam.

    The OpenAI runner owns enforcement (it fetches + hot-reloads its own
    binding per run), so the native ``enforce_policy`` / ``get_agent``
    path must NOT run for an OpenAI agent.
    """
    captured = _patched_runtime_deps
    captured["framework"] = AgentFramework.OPENAI

    class _FakeRunner:
        def __init__(self, *, approval_handler: Any = None) -> None:
            captured["runner_approval_handler"] = approval_handler

    monkeypatch.setattr("hexgate.adapters.openai.runner.HexgateRunner", _FakeRunner)

    sentinel_agent = object()
    handler = object()
    runtime = build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=sentinel_agent,
        description=None,
        approval_handler=handler,
        auto_register=False,
        console=Console(),
    )

    # The OpenAI runner was constructed with the serve approval handler.
    assert captured["runner_approval_handler"] is handler
    # The runtime wraps the raw OpenAI agent and binds a streaming seam.
    assert runtime.agent is sentinel_agent
    assert runtime.astream_normalized is not None
    assert runtime.agent_name == "customer_bot"
    # The native policy-fetch path did NOT run for OpenAI.
    assert "get_agent_name" not in captured
    assert "enforced_agent" not in captured


def test_build_runtime_google_uses_driver_and_skips_enforce(
    _patched_runtime_deps: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A Google agent builds a GoogleServeDriver and binds its seam, skipping
    the native policy-fetch path (the ADK runner owns enforcement)."""
    captured = _patched_runtime_deps
    captured["framework"] = AgentFramework.GOOGLE

    class _FakeDriver:
        def __init__(
            self,
            *,
            agent: Any,
            app_name: str,
            approval_handler: Any = None,
            api_key: Any = None,
        ) -> None:
            captured["google_agent"] = agent
            captured["google_app_name"] = app_name
            captured["google_approval"] = approval_handler

        async def astream(self, *_a: Any, **_k: Any):
            if False:  # pragma: no cover — empty async generator
                yield None

    monkeypatch.setattr(
        "hexgate.adapters.google.streaming.GoogleServeDriver", _FakeDriver
    )

    sentinel_agent = object()
    handler = object()
    runtime = build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=sentinel_agent,
        description=None,
        approval_handler=handler,
        auto_register=False,
        console=Console(),
    )

    assert captured["google_agent"] is sentinel_agent
    assert captured["google_app_name"] == "customer_bot"
    assert captured["google_approval"] is handler
    assert runtime.agent is sentinel_agent
    assert runtime.astream_normalized is not None
    assert "get_agent_name" not in captured
    assert "enforced_agent" not in captured


def test_build_runtime_pydantic_uses_driver_and_skips_enforce(
    _patched_runtime_deps: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A Pydantic AI agent builds a PydanticServeDriver and binds its seam,
    skipping the native policy-fetch path (wrap_pydantic_agent owns it)."""
    captured = _patched_runtime_deps
    captured["framework"] = AgentFramework.PYDANTIC_AI

    class _FakeDriver:
        def __init__(
            self, *, agent: Any, approval_handler: Any = None, api_key: Any = None
        ) -> None:
            captured["pydantic_agent"] = agent
            captured["pydantic_approval"] = approval_handler

        async def astream(self, *_a: Any, **_k: Any):
            if False:  # pragma: no cover — empty async generator
                yield None

    monkeypatch.setattr(
        "hexgate.adapters.pydantic_ai.streaming.PydanticServeDriver", _FakeDriver
    )

    sentinel_agent = object()
    handler = object()
    runtime = build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=sentinel_agent,
        description=None,
        approval_handler=handler,
        auto_register=False,
        console=Console(),
    )

    assert captured["pydantic_agent"] is sentinel_agent
    assert captured["pydantic_approval"] is handler
    assert runtime.agent is sentinel_agent
    assert runtime.astream_normalized is not None
    assert "get_agent_name" not in captured
    assert "enforced_agent" not in captured


# ---------------------------------------------------------------------------
# _bind_subagents — serve-time per-sub-agent policy binding (leg 3)
#
# The serve path enforces only the ROOT's policy; these cover the walk that
# binds each *registered* sub-agent to its own (dashboard-editable) platform
# policy, so an edit to a sub-agent lands instead of the local one running.
# ---------------------------------------------------------------------------

from hexgate.agents import factory  # noqa: E402  — section-scoped
from hexgate.cli._common import _bind_subagents  # noqa: E402  — section-scoped
from hexgate.cloud.client import HexgateError  # noqa: E402  — section-scoped

# A minimal parseable policy — one ``default`` role in allow mode. Enough for
# platform_policy_from_payload's pydantic path (no bundle_* fields → unsigned).
_SUBAGENT_POLICY_YAML = (
    "version: 1\nroles:\n  default:\n    default_policy:\n      mode: allow\n"
)


class _BoundMarker:
    """A distinct stand-in returned by the enforce spy, so a test can prove the
    bound child (not the original) was swapped into the delegation tool."""

    def __init__(self, name: str | None) -> None:
        self.name = name


class _FakeSubagentClient:
    """A HexgateClient stand-in for the bind walk: serves a policy payload for
    each ``registered`` name, and raises ``HexgateError(status=...)`` otherwise
    (404 for unknown names, or a caller-supplied status via ``errors``)."""

    def __init__(
        self, registered: set[str], *, errors: dict[str, int] | None = None
    ) -> None:
        self.registered = registered
        self.errors = errors or {}
        self.asked: list[str] = []

    def get_agent(self, name: str, *, if_none_match: str | None = None):
        self.asked.append(name)
        if name in self.errors:
            raise HexgateError(f"boom {name}", status=self.errors[name])
        if name not in self.registered:
            raise HexgateError(f"agent {name!r} not found", status=404)
        return {"policy_yaml": _SUBAGENT_POLICY_YAML}, f"etag-{name}"

    def public_key_bytes(self) -> bytes:
        # Unsigned payload path never consults this — 32 zero bytes satisfy the
        # type contract (mirrors _FakeClient above).
        return b"\x00" * 32


@pytest.fixture
def _hermetic_agents(monkeypatch: pytest.MonkeyPatch):
    """Return a builder for real HexgateAgents with the graph + handler stubbed
    (so as_tool / with_tools / enforce_policy work without a live LLM), and the
    governance env cleared so construction never tries to bind on its own."""
    monkeypatch.setattr(
        factory, "create_langchain_agent", lambda **kwargs: "graph-instance"
    )
    monkeypatch.setattr(
        factory, "get_langfuse_handler", lambda **kwargs: "handler-instance"
    )
    for var in (
        "HEXGATE_API_KEY",
        "HEXGATE_LOCAL_POLICY",
        "HEXGATE_BIND_AGENTS",
        "HEXGATE_LOCAL_MODE",
    ):
        monkeypatch.delenv(var, raising=False)

    def _agent(name: str, tools: Any = ()) -> Any:
        agent, _ = factory.create_agent("m", tools=list(tools), name=name)
        return agent

    return _agent


def _spy_enforce(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Patch the module-level ``enforce_policy`` _bind_subagents calls, recording
    the (agent name, policy, source) each invocation saw and returning a marker."""
    calls: list[dict[str, Any]] = []

    def spy(agent: Any, policy: Any, **kw: Any) -> _BoundMarker:
        name = getattr(agent, "name", None)
        calls.append({"name": name, "policy": policy, "source": kw.get("source")})
        return _BoundMarker(name)

    monkeypatch.setattr(factory, "enforce_policy", spy)
    return calls


def _only_subagent_tool(agent: Any) -> Any:
    from hexgate.adapters.langchain.tools import SubagentTool

    subs = [t for t in agent.tools if isinstance(t, SubagentTool)]
    assert len(subs) == 1
    return subs[0]


def test_bind_subagents_binds_registered_child(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A registered sub-agent is fetched and enforced with ITS OWN platform
    policy + a refresh source, and the bound child is swapped into the tool."""
    from hexgate.security.source import PlatformPolicySource

    child = _hermetic_agents("child_bot")
    parent = _hermetic_agents("parent_bot", tools=[child.as_tool(name="delegate")])
    calls = _spy_enforce(monkeypatch)
    client = _FakeSubagentClient(registered={"child_bot"})

    bound = _bind_subagents(parent, client, approval_handler=None)

    # Fetched + enforced the child under its own name.
    assert client.asked == ["child_bot"]
    assert [c["name"] for c in calls] == ["child_bot"]
    # With the CLOUD policy (the fetched policy_yaml declared ``default``)...
    assert "default" in calls[0]["policy"].roles
    # ...and a platform refresh source, so a dashboard edit hot-reloads.
    assert isinstance(calls[0]["source"], PlatformPolicySource)
    # The bound child replaced the local one in the delegation tool, and the
    # parent was rebuilt (not mutated in place).
    assert bound is not parent
    assert isinstance(_only_subagent_tool(bound).child, _BoundMarker)


def test_bind_subagents_leaves_unregistered_child_untouched(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fail-soft: a child the platform doesn't know (404) is left exactly as the
    visitor built it — binding a partially-registered tree degrades to local
    child enforcement rather than raising."""
    child = _hermetic_agents("child_bot")
    parent = _hermetic_agents("parent_bot", tools=[child.as_tool(name="delegate")])
    calls = _spy_enforce(monkeypatch)
    client = _FakeSubagentClient(registered=set())  # child_bot → 404

    bound = _bind_subagents(parent, client, approval_handler=None)

    assert client.asked == ["child_bot"]  # we tried to fetch it
    assert calls == []  # but never enforced a policy on it
    # Nothing changed → same parent object, original local child still mounted.
    assert bound is parent
    assert _only_subagent_tool(bound).child is child


def test_bind_subagents_recurses_into_grandchild(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The walk is post-order: a grandchild is bound before its parent, so the
    child we enforce already carries its own bound sub-agents."""
    grandchild = _hermetic_agents("grandchild_bot")
    child = _hermetic_agents("child_bot", tools=[grandchild.as_tool(name="deeper")])
    parent = _hermetic_agents("parent_bot", tools=[child.as_tool(name="delegate")])
    calls = _spy_enforce(monkeypatch)
    client = _FakeSubagentClient(registered={"child_bot", "grandchild_bot"})

    _bind_subagents(parent, client, approval_handler=None)

    # Grandchild fetched + enforced before its parent (child_bot).
    assert client.asked == ["grandchild_bot", "child_bot"]
    assert [c["name"] for c in calls] == ["grandchild_bot", "child_bot"]


def test_bind_subagents_propagates_non_404_error(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A real API failure (5xx / unreachable) is NOT the fail-soft case — it
    propagates instead of silently downgrading the child to stale local policy."""
    child = _hermetic_agents("child_bot")
    parent = _hermetic_agents("parent_bot", tools=[child.as_tool(name="delegate")])
    _spy_enforce(monkeypatch)
    client = _FakeSubagentClient(registered=set(), errors={"child_bot": 503})

    with pytest.raises(HexgateError):
        _bind_subagents(parent, client, approval_handler=None)


def test_bind_subagents_fails_loud_on_none_payload_for_registered_child(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A None body (impossible without If-None-Match) for a registered child is
    fail-LOUD, matching the root fetch — never a silent downgrade to local policy."""

    class _NonePayloadClient:
        def get_agent(self, name: str, *, if_none_match: str | None = None):
            return None, "etag-x"

        def public_key_bytes(self) -> bytes:
            return b"\x00" * 32

    child = _hermetic_agents("child_bot")
    parent = _hermetic_agents("parent_bot", tools=[child.as_tool(name="delegate")])
    _spy_enforce(monkeypatch)

    with pytest.raises(RuntimeError, match="no payload"):
        _bind_subagents(parent, _NonePayloadClient(), approval_handler=None)


def test_bind_subagents_propagates_undecodable_registered_policy(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A registered child whose policy won't decode is fail-LOUD, not fail-soft:
    unlike a 404 (never registered → local is intended), a broken *registered*
    policy is a misconfiguration we refuse to serve ungoverned — same as the root."""
    child = _hermetic_agents("child_bot")
    parent = _hermetic_agents("parent_bot", tools=[child.as_tool(name="delegate")])
    _spy_enforce(monkeypatch)
    client = _FakeSubagentClient(registered={"child_bot"})  # 200, but decode fails:

    def boom(*_a: Any, **_k: Any) -> Any:
        raise ValueError("policy won't decode")

    monkeypatch.setattr("hexgate.security.binding.platform_policy_from_payload", boom)

    with pytest.raises(ValueError, match="won't decode"):
        _bind_subagents(parent, client, approval_handler=None)


def test_bind_subagents_memoizes_shared_child(
    _hermetic_agents: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An agent mounted under several parents (a DAG) is fetched + enforced once,
    not once per mount — the bind is memoized by target_name."""
    shared = _hermetic_agents("shared_bot")
    p1 = _hermetic_agents("parent_one", tools=[shared.as_tool(name="use_shared")])
    p2 = _hermetic_agents("parent_two", tools=[shared.as_tool(name="use_shared")])
    root = _hermetic_agents(
        "root_bot",
        tools=[p1.as_tool(name="to_p1"), p2.as_tool(name="to_p2")],
    )
    calls = _spy_enforce(monkeypatch)
    client = _FakeSubagentClient(registered={"shared_bot", "parent_one", "parent_two"})

    _bind_subagents(root, client, approval_handler=None)

    # shared_bot fetched + enforced exactly once despite two mount points.
    assert client.asked.count("shared_bot") == 1
    assert [c["name"] for c in calls].count("shared_bot") == 1


def test_build_runtime_binds_subagents_by_default(
    _patched_runtime_deps: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Binding is default-on for the native serve path, independent of
    registration: the root always binds here, so sub-agents do too. This is the
    steady-state case — a tree registered earlier, served without
    ``--register-subagents`` — where the sub-agents must still hot-reload."""
    seen: dict[str, Any] = {}

    def spy_bind(agent: Any, client: Any, approval_handler: Any) -> Any:
        seen["called"] = True
        return agent

    monkeypatch.setattr("hexgate.cli._common._bind_subagents", spy_bind)

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=True,  # note: NOT auto_register_subagents
        console=Console(),
    )

    assert seen.get("called") is True


def test_build_runtime_skips_subagent_bind_when_disabled(
    _patched_runtime_deps: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """``bind_subagents=False`` opts out — sub-agents serve on local policy only,
    the root still binds as usual."""
    called = {"n": 0}

    def spy_bind(agent: Any, client: Any, approval_handler: Any) -> Any:
        called["n"] += 1
        return agent

    monkeypatch.setattr("hexgate.cli._common._bind_subagents", spy_bind)

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=True,
        bind_subagents=False,
        console=Console(),
    )

    assert called["n"] == 0


def test_serve_parser_exposes_no_bind_subagents_flag() -> None:
    """The documented opt-out is reachable from the CLI: binding is on by
    default, and ``--no-bind-subagents`` flips it off."""
    from hexgate.cli import _build_parser

    parser = _build_parser()
    assert parser.parse_args(["serve", "mod:attr"]).no_bind_subagents is False
    assert (
        parser.parse_args(
            ["serve", "mod:attr", "--no-bind-subagents"]
        ).no_bind_subagents
        is True
    )


# ---------------------------------------------------------------------------
# --attributes-schema on serve
# ---------------------------------------------------------------------------

from pydantic import BaseModel  # noqa: E402  — section-scoped

from hexgate.manifest.models import AttributesSchema  # noqa: E402  — section-scoped


class BadAttributes(BaseModel):
    score: float


def test_serve_and_register_parsers_expose_attributes_schema_flag() -> None:
    """Both commands take the flag, defaulting to None, so neither can drop it."""
    from hexgate.cli import _build_parser

    parser = _build_parser()
    spec = "my_app.context:CallerAttributes"
    assert parser.parse_args(["serve", "mod:attr"]).attributes_schema is None
    assert (
        parser.parse_args(
            ["serve", "mod:attr", "--attributes-schema", spec]
        ).attributes_schema
        == spec
    )
    assert parser.parse_args(["register", "--agent", "m:a"]).attributes_schema is None
    assert (
        parser.parse_args(
            ["register", "--agent", "m:a", "--attributes-schema", spec]
        ).attributes_schema
        == spec
    )


def test_build_runtime_passes_attributes_schema_to_create_manifest(
    _patched_runtime_deps: dict[str, Any],
) -> None:
    """The loaded contract reaches the manifest serve registers."""
    schema = AttributesSchema(attributes={})

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=True,
        attributes_schema=schema,
        console=Console(),
    )

    assert _patched_runtime_deps["attributes_schema"] is schema


def test_build_runtime_register_tree_reuses_root_manifest_with_schema(
    _patched_runtime_deps: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With sub-agents, the contract rides only on the root manifest."""
    captured = _patched_runtime_deps

    def fake_register_tree(agent, **kwargs: Any) -> dict:
        captured["register_tree_kwargs"] = kwargs
        return {"created": True, "version": 1}

    monkeypatch.setattr(
        "hexgate.cli.register.register.register_tree", fake_register_tree
    )

    build_runtime_from_local_agent(
        _stub_settings(),
        agent_obj=object(),
        description=None,
        approval_handler=None,
        auto_register=True,
        auto_register_subagents=True,
        attributes_schema=AttributesSchema(attributes={}),
        console=Console(),
    )

    kwargs = captured["register_tree_kwargs"]
    assert "manifest" in kwargs
    assert "attributes_schema" not in kwargs


def test_serve_main_bad_attributes_schema_exits_cleanly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An unsupported contract exits 1 before anything is registered."""
    import argparse

    built: list[bool] = []
    monkeypatch.setattr(serve, "bootstrap", lambda: _stub_settings())
    monkeypatch.setattr(
        serve,
        "build_runtime_from_local_agent",
        lambda *a, **k: built.append(True),
    )
    real_load_spec = serve.load_spec
    monkeypatch.setattr(
        serve,
        "load_spec",
        lambda spec: object() if spec == "agent:obj" else real_load_spec(spec),
    )
    args = argparse.Namespace(
        agent_spec="agent:obj",
        description=None,
        approval_mode="auto-deny",
        no_auto_register=False,
        attributes_schema=f"{__name__}:BadAttributes",
    )

    assert serve.main(args) == 1
    assert built == []
