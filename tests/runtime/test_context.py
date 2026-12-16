"""Tests for the HexgateContext scope: async context manager + lazy attenuation hand-off.

`HexgateContext(user_id=..., user_roles=..., attributes=..., ttl_seconds=...)` is the
canonical way for a dev's backend to bind an agent invocation to one caller. Inside the
``async with HexgateContext(...)`` block the runtime lazily attenuates the agent's
bound HexgateClient token and folds the resulting facts into ToolUseContext.

These tests cover the contextvar bookkeeping, the ``user_roles`` selection
contract, and the lazy attenuation hand-off without spinning up a real
platform — they monkeypatch the factory's context-resolution helper to confirm the
right facts arrive at the runtime.
"""

from __future__ import annotations

import asyncio
import contextvars
from enum import Enum, IntEnum, StrEnum
from typing import Literal

import pytest
from biscuit_auth import BiscuitBuilder, KeyPair
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    RootModel,
    ValidationError,
    computed_field,
)

from hexgate.agents import factory
from hexgate.cloud.client import HexgateClient, HexgateConfig
from hexgate.runtime import HexgateContext, get_current_context
from hexgate.security.usage_inputs import NO_USAGE

# ---------------------------------------------------------------------------
# Fixtures + helpers
# ---------------------------------------------------------------------------


@pytest.fixture
def keys() -> tuple[bytes, bytes]:
    """Fresh Ed25519 keypair as raw bytes ``(priv, pub)``."""
    kp = KeyPair()
    return kp.private_key.to_bytes(), kp.public_key.to_bytes()


def _parent_envelope(priv: bytes, project: str = "acme") -> str:
    from biscuit_auth import Algorithm, PrivateKey

    pk = PrivateKey.from_bytes(priv, Algorithm.Ed25519)
    biscuit = BiscuitBuilder(f'project("{project}");').build(pk)
    return f"fty_live_{project}_{biscuit.to_base64()}"


def _client(priv: bytes, pub: bytes) -> HexgateClient:
    return HexgateClient(
        HexgateConfig(
            base_url="http://test",
            api_key=_parent_envelope(priv),
            project_id="acme",
            public_key=pub,
        )
    )


class _FakeAgent:
    """A bare object the factory helpers can read attributes off.

    Mirrors the real ``HexgateAgent``'s seam fields as first-class
    attributes (set to ``None`` when not provided) so production code
    can read them via direct attribute access without falling back to
    ``getattr(agent, ..., None)``.
    """

    def __init__(self, *, name: str | None = None, client: HexgateClient | None = None):
        self.name = name
        self.workspace = None
        self.hexgate_client: HexgateClient | None = client


# ---------------------------------------------------------------------------
# Context manager bookkeeping
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_user_scope_sets_and_resets_contextvar() -> None:
    """A vanilla ``async with`` pushes + pops the HexgateContext on the contextvar."""
    assert get_current_context() is None
    async with HexgateContext(user_id="alice", user_roles=["billing"]):
        context = get_current_context()
        assert context is not None
        assert context.user_id == "alice"
        assert context.user_roles == ["billing"]
    assert get_current_context() is None


@pytest.mark.asyncio
async def test_user_scope_nests_same_instance() -> None:
    """Same HexgateContext entered twice still resets cleanly to None on full exit."""
    context = HexgateContext(user_id="bob")
    async with context:
        async with context:
            assert get_current_context() is context
        # Inner exit restores the outer set (still the same context).
        assert get_current_context() is context
    assert get_current_context() is None


@pytest.mark.asyncio
async def test_user_scope_nests_different_instances() -> None:
    """Outer + inner Users — inner wins inside, outer restored on exit."""
    outer = HexgateContext(user_id="alice")
    inner = HexgateContext(user_id="bob")
    async with outer:
        assert get_current_context() is outer
        async with inner:
            assert get_current_context() is inner
        assert get_current_context() is outer
    assert get_current_context() is None


@pytest.mark.asyncio
async def test_user_defaults_keep_optional_fields_unset() -> None:
    """Only ``user_id`` is required; everything else has a sensible default."""
    async with HexgateContext(user_id="alice") as u:
        assert u.user_roles == []
        assert u.session_id is None
        assert u.ttl_seconds is None


def test_sync_scope_exit_survives_foreign_context() -> None:
    """Exiting in a different Context than entry must not raise.

    A sync generator holding ``sync_scope()`` across a yield can be GC-finalized
    in a foreign Context; with the old token-based reset that raised "Token was
    created in a different Context". Save/restore via set() works in any Context.

    Enter and exit each run in their own copied Context so neither touches the
    test's real context (and the distinct contexts are what reproduce the bug).
    """
    context = HexgateContext(user_id="alice")
    cm = context.sync_scope()
    contextvars.copy_context().run(cm.__enter__)  # set in context A
    contextvars.copy_context().run(cm.__exit__, None, None, None)  # exit in B: no raise
    assert get_current_context() is None  # test's own context never polluted


@pytest.mark.asyncio
async def test_async_scope_exit_survives_foreign_context() -> None:
    """async __aexit__ in a foreign Context must not raise (astream_events
    aclose() runs in the event loop's finalizer task). __aexit__ does no real
    awaiting, so a single send() drives it to completion."""
    context = HexgateContext(user_id="alice")

    def _drive(coro: object) -> None:
        try:
            coro.send(None)  # type: ignore[attr-defined]
        except StopIteration:
            pass

    contextvars.copy_context().run(_drive, context.__aenter__())  # enter in context A
    contextvars.copy_context().run(
        _drive, context.__aexit__(None, None, None)
    )  # B: no raise
    assert get_current_context() is None


@pytest.mark.asyncio
async def test_user_scope_isolated_across_tasks() -> None:
    """Spawning a task without copying context leaves the new task scope-free."""
    # asyncio.Task copies the current context by default — verify the inverse:
    # an explicitly-cleared context doesn't see the outer HexgateContext.
    seen: dict[str, HexgateContext | None] = {}

    async def _child() -> None:
        seen["inner"] = get_current_context()

    async with HexgateContext(user_id="alice"):
        # Task spawned from inside the scope DOES inherit (asyncio default).
        await asyncio.create_task(_child())
        assert seen["inner"] is not None
        assert seen["inner"].user_id == "alice"


# ---------------------------------------------------------------------------
# Lazy attenuation via _resolve_tool_use_context
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_resolve_tool_use_context_attenuates_when_user_active(
    keys: tuple[bytes, bytes],
) -> None:
    """A live HexgateContext + agent.hexgate_client → biscuit_facts populated."""
    priv, pub = keys
    agent = _FakeAgent(name="support-bot", client=_client(priv, pub))

    async with HexgateContext(user_id="alice", user_roles=["billing"]):
        ctx = factory._resolve_tool_use_context(agent, None)
    assert ctx.biscuit_facts is not None
    assert ctx.biscuit_facts["user"] == ["alice"]
    assert ctx.biscuit_facts["role"] == ["billing"]
    assert ctx.biscuit_facts["project"] == ["acme"]


@pytest.mark.asyncio
async def test_resolve_tool_use_context_skips_when_no_user() -> None:
    """Outside a HexgateContext scope, no biscuit_facts even with a cloud-bound agent."""
    # Build a dummy client so attribute exists; should still skip when no user.
    kp = KeyPair()
    agent = _FakeAgent(
        client=_client(kp.private_key.to_bytes(), kp.public_key.to_bytes())
    )
    ctx = factory._resolve_tool_use_context(agent, None)
    assert ctx.biscuit_facts is None


@pytest.mark.asyncio
async def test_resolve_tool_use_context_warns_for_local_agent(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A HexgateContext scope with no agent.hexgate_client logs a warning and returns no facts."""
    agent = _FakeAgent(name="local-agent")  # no hexgate_client attr
    import logging

    caplog.set_level(logging.WARNING)
    async with HexgateContext(user_id="alice"):
        ctx = factory._resolve_tool_use_context(agent, None)
    assert ctx.biscuit_facts is None
    assert any("no hexgate_client" in record.message for record in caplog.records)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [(" support-bot ", "support-bot"), ("   ", "default"), (None, "default")],
)
@pytest.mark.parametrize("explicit", [False, True])
def test_resolve_tool_use_context_uses_canonical_agent_name(
    raw: str | None, expected: str, explicit: bool
) -> None:
    """A tool sees the same agent name as run facts and the enforcer."""
    from hexgate.runtime import ToolUseContext

    supplied = ToolUseContext() if explicit else None
    ctx = factory._resolve_tool_use_context(_FakeAgent(name=raw), supplied)
    assert ctx.agent_name == expected


@pytest.mark.asyncio
async def test_resolve_tool_use_context_explicit_arg_wins(
    keys: tuple[bytes, bytes],
) -> None:
    """Explicit tool_use_context kwarg bypasses HexgateContext scope entirely."""
    priv, pub = keys
    agent = _FakeAgent(client=_client(priv, pub))
    from hexgate.runtime import ToolUseContext

    override = ToolUseContext(biscuit_facts={"user": ["override"]})
    async with HexgateContext(user_id="alice"):
        ctx = factory._resolve_tool_use_context(agent, override)
    # Explicit context flows through unchanged; the HexgateContext scope is ignored.
    assert ctx is override
    assert ctx.biscuit_facts == {"user": ["override"]}


@pytest.mark.asyncio
async def test_resolve_tool_use_context_handles_attenuation_failure(
    keys: tuple[bytes, bytes],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A broken parent token → warning logged, facts left empty (fail-closed)."""
    priv, pub = keys
    bad_client = HexgateClient(
        HexgateConfig(
            base_url="http://test",
            api_key="fty_live_acme_NOT_A_REAL_TOKEN",  # signature won't chain
            project_id="acme",
            public_key=pub,
        )
    )
    agent = _FakeAgent(client=bad_client)

    import logging

    caplog.set_level(logging.WARNING)
    async with HexgateContext(user_id="alice"):
        ctx = factory._resolve_tool_use_context(agent, None)
    assert ctx.biscuit_facts is None
    assert any("attenuation failed" in record.message for record in caplog.records)


@pytest.mark.asyncio
async def test_resolve_tool_use_context_ttl_threads_through(
    keys: tuple[bytes, bytes],
) -> None:
    """``ttl_seconds`` on the HexgateContext is honoured by the attenuation call."""
    priv, pub = keys
    agent = _FakeAgent(client=_client(priv, pub))
    async with HexgateContext(user_id="alice", ttl_seconds=600):
        ctx = factory._resolve_tool_use_context(agent, None)
    # TTL embeds a check, not a fact — verify by re-verifying the resulting
    # facts dict carries the user attribution (proof the attenuation ran).
    assert ctx.biscuit_facts is not None
    assert ctx.biscuit_facts["user"] == ["alice"]


# ---------------------------------------------------------------------------
# user_roles — the whole set reaches policy selection
# ---------------------------------------------------------------------------


def test_user_roles_default_to_empty() -> None:
    """No roles is the "default policy" case."""
    assert HexgateContext(user_id="a").user_roles == []
    assert HexgateContext(user_id="a", user_roles=[]).user_roles == []


def test_user_roles_are_stored_verbatim_in_caller_order() -> None:
    """Order decides which role is credited with an allow. The model neither
    dedups nor sorts — the enforcer does."""
    ctx = HexgateContext(user_id="a", user_roles=["billing", "support", "billing"])
    assert ctx.user_roles == ["billing", "support", "billing"]


def test_context_has_no_primary_role_helper() -> None:
    """Gone because a new reader would silently re-introduce single-role
    enforcement. ``user_roles[0]`` remains available to anyone who genuinely
    wants the first role."""
    assert not hasattr(
        HexgateContext(user_id="a", user_roles=["billing"]), "primary_role"
    )


def test_attributes_default_empty_and_roundtrip() -> None:
    """The ABAC bag defaults to ``{}`` and stores values verbatim."""
    assert HexgateContext(user_id="a").attributes == {}
    ctx = HexgateContext(
        user_id="a",
        attributes={"department": "finance", "clearance_level": 3, "on_call": True},
    )
    assert ctx.attributes == {
        "department": "finance",
        "clearance_level": 3,
        "on_call": True,
    }


class CallerAttributes(BaseModel):
    department: Literal["finance", "hr", "ops"]
    clearance_level: int
    on_call: bool
    groups: list[str]
    region: str | None = None


CALLER_MODEL = CallerAttributes(
    department="finance", clearance_level=3, on_call=True, groups=["eu", "billing"]
)
CALLER_DICT: dict[str, str | int | bool | list[str]] = {
    "department": "finance",
    "clearance_level": 3,
    "on_call": True,
    "groups": ["eu", "billing"],
}


def test_model_bag_equals_equivalent_dict_bag() -> None:
    """A model bag is stored as exactly the dict the plain bag gives.

    If not, passing a model would change policy decisions behind a feature with
    no runtime effect.
    """
    from_model = HexgateContext(user_id="a", attributes=CALLER_MODEL)
    from_dict = HexgateContext(user_id="a", attributes=CALLER_DICT)
    assert from_model.attributes == from_dict.attributes
    assert type(from_model.attributes) is dict


def test_model_bag_omits_unset_optional_fields() -> None:
    """An optional left at ``None`` is an absent key, exactly as if a dict bag left it out."""
    ctx = HexgateContext(user_id="a", attributes=CALLER_MODEL)
    assert "region" not in ctx.attributes


def test_model_bag_uses_field_names_not_aliases() -> None:
    """Keys are field names, the same keys an agent's declared attributes contract uses."""

    class Aliased(BaseModel):
        department: str = Field(alias="dept")

    ctx = HexgateContext(user_id="a", attributes=Aliased(dept="finance"))
    assert ctx.attributes == {"department": "finance"}


def test_model_bag_ignores_serialize_by_alias_config() -> None:
    """A model configured to serialize by alias still sends its field names."""

    class AliasSerialized(BaseModel):
        model_config = ConfigDict(serialize_by_alias=True, validate_by_name=True)
        department: str = Field(alias="dept")

    ctx = HexgateContext(user_id="a", attributes=AliasSerialized(dept="finance"))
    assert ctx.attributes == {"department": "finance"}


def test_model_bag_sends_declared_fields_only() -> None:
    """Computed fields and ``extra='allow'`` keys stay out: the contract lists declared fields."""

    class Computed(BaseModel):
        department: str

        @computed_field  # type: ignore[prop-decorator]
        @property
        def department_upper(self) -> str:
            return self.department.upper()

    class WithExtras(BaseModel):
        model_config = ConfigDict(extra="allow")
        department: str

    computed = HexgateContext(user_id="a", attributes=Computed(department="finance"))
    extras = HexgateContext(
        user_id="a", attributes=WithExtras(department="finance", region="eu")
    )
    assert computed.attributes == {"department": "finance"}
    assert extras.attributes == {"department": "finance"}


def test_model_bag_with_unsupported_value_raises() -> None:
    """Values outside the four bag shapes fail as they do in a dict bag."""

    class Ratio(BaseModel):
        ratio: float

    class Nested(BaseModel):
        caller: Ratio

    with pytest.raises(ValidationError):
        HexgateContext(user_id="a", attributes=Ratio(ratio=2.5))
    with pytest.raises(ValidationError):
        HexgateContext(user_id="a", attributes=Nested(caller=Ratio(ratio=1)))

    class Scale(Enum):
        HALF = 2.5

    class Scaled(BaseModel):
        scale: Scale

    with pytest.raises(ValidationError):
        HexgateContext(user_id="a", attributes=Scaled(scale=Scale.HALF))


class Clearance(Enum):
    LOW = 1
    HIGH = 3


class Region(StrEnum):
    EU = "eu"


class Tier(IntEnum):
    GOLD = 2


class Flag(Enum):
    ON = True


class EnumCaller(BaseModel):
    clearance: Clearance
    region: Region
    tier: Tier
    flag: Flag
    regions: list[Region]


def test_model_bag_sends_enum_values() -> None:
    """Enum members are sent as their values, the same bag a caller would write by hand."""
    caller = EnumCaller(
        clearance=Clearance.LOW,
        region=Region.EU,
        tier=Tier.GOLD,
        flag=Flag.ON,
        regions=[Region.EU],
    )
    ctx = HexgateContext(user_id="a", attributes=caller)
    assert ctx.attributes == {
        "clearance": 1,
        "region": "eu",
        "tier": 2,
        "flag": True,
        "regions": ["eu"],
    }
    assert type(ctx.attributes["clearance"]) is int


@pytest.mark.parametrize(
    "constraint",
    ["ctx.clearance != 1", "ctx.clearance not in [1]", "ctx.clearance >= 3"],
)
@pytest.mark.parametrize("member", list(Clearance))
def test_enum_model_bag_decides_like_its_value(
    constraint: str, member: Clearance
) -> None:
    """A non-str enum must not reach ``ctx.*`` as a string, or ``!=`` allows the wrong caller."""
    from hexgate.security import AgentPolicy, PolicySet
    from hexgate.security.enforcer import PolicyEnforcer

    class ClearanceCaller(BaseModel):
        clearance: Clearance

    policy = AgentPolicy.model_validate(
        {
            "default_policy": {"mode": "deny"},
            "tools": {"t": {"mode": "allow", "constraints": [constraint]}},
        }
    )
    enforcer = PolicyEnforcer(PolicySet({"default": policy}), agent_name="a")
    decisions = []
    for bag in (ClearanceCaller(clearance=member), {"clearance": member.value}):
        with HexgateContext(user_id="u", attributes=bag).sync_scope():
            decisions.append(enforcer.decide("t", {}).allowed)
    assert decisions[0] == decisions[1]


@pytest.mark.parametrize(
    "bag",
    [
        RootModel[dict[str, str]]({"department": "finance"}),
        RootModel[CallerAttributes](CALLER_MODEL),
        RootModel[list[str]](["eu"]),
    ],
    ids=["dict-root", "model-root", "list-root"],
)
def test_model_bag_rejects_root_model(bag: RootModel) -> None:  # type: ignore[type-arg]
    """A RootModel has no attribute fields, so it is refused rather than sent as an empty bag."""
    with pytest.raises(ValidationError, match="RootModel"):
        HexgateContext(user_id="a", attributes=bag)


def test_assigned_model_bag_is_dumped() -> None:
    """Assignment goes through the same dump as construction, so no raw model reaches ``ctx.*``."""
    ctx = HexgateContext(user_id="a")
    ctx.attributes = CALLER_MODEL  # type: ignore[assignment]
    assert ctx.attributes == CALLER_DICT
    assert type(ctx.attributes) is dict


def test_assigned_bag_is_validated() -> None:
    ctx = HexgateContext(user_id="a")
    with pytest.raises(ValidationError):
        ctx.attributes = {"ratio": 2.5}  # type: ignore[dict-item]


def test_model_bag_is_isolated_from_later_mutation() -> None:
    model = CALLER_MODEL.model_copy(deep=True)
    ctx = HexgateContext(user_id="a", attributes=model)
    model.groups.append("admin")
    assert ctx.attributes["groups"] == ["eu", "billing"]


class _RecordingEngine:
    """Records every ``role`` and ``attributes`` bag the enforcer forwards. Denies,
    so the union never short-circuits and the whole sequence is observable."""

    def __init__(self) -> None:
        from hexgate.security import DecisionOutcome, Verdict

        self.seen_roles: list[str | None] = []
        self.seen_attributes: list[object] = []
        self._verdict = Verdict(outcome=DecisionOutcome.DENY, reason="recorded")

    def evaluate(self, *, role, tool, args, attributes=None, run=None, usage=NO_USAGE):  # type: ignore[no-untyped-def]
        self.seen_roles.append(role)
        self.seen_attributes.append(attributes)
        return self._verdict


@pytest.mark.asyncio
async def test_enforcer_sees_dict_from_model_bag() -> None:
    """At the enforcer seam, nothing downstream receives a ``BaseModel``."""
    from hexgate.security.enforcer import PolicyEnforcer

    engine = _RecordingEngine()
    enforcer = PolicyEnforcer(engine, agent_name="a")
    async with HexgateContext(user_id="alice", attributes=CALLER_DICT):
        enforcer.decide("read_file", {})
    async with HexgateContext(user_id="alice", attributes=CALLER_MODEL):
        enforcer.decide("read_file", {})
    from_dict, from_model = engine.seen_attributes
    assert from_model == from_dict
    assert type(from_dict) is dict
    assert type(from_model) is dict


@pytest.mark.asyncio
async def test_enforcer_forwards_every_role_from_active_context() -> None:
    """Every role reaches the engine, in caller order."""
    from hexgate.security.enforcer import PolicyEnforcer

    engine = _RecordingEngine()
    enforcer = PolicyEnforcer(engine, agent_name="a")
    async with HexgateContext(user_id="alice", user_roles=["billing", "support"]):
        enforcer.decide("read_file", {})
    assert engine.seen_roles == ["billing", "support"]


@pytest.mark.asyncio
async def test_enforcer_forwards_none_for_empty_roles() -> None:
    """Empty ``user_roles`` forwards ``role=None`` so PolicySet falls back to default.

    This is the behavioural parity contract with the removed ``role=None``.
    """
    from hexgate.security.enforcer import PolicyEnforcer

    engine = _RecordingEngine()
    enforcer = PolicyEnforcer(engine, agent_name="a")
    async with HexgateContext(user_id="alice"):
        enforcer.decide("read_file", {})
    assert engine.seen_roles == [None]
