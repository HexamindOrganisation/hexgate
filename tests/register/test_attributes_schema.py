"""The ``ctx.*`` contract: normalization, the agent stamp and ``create_manifest``."""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections.abc import Sequence
from enum import Enum, IntEnum, StrEnum
from typing import Annotated, Any, Literal, Optional

import pytest
import typing_extensions
from pydantic import BaseModel, Field, StringConstraints, create_model

from hexgate import HexgateContext
from hexgate.manifest import create_manifest
from hexgate.manifest.attributes import (
    ATTRIBUTES_SCHEMA_ATTR,
    attach_attributes_schema,
    normalize_attributes_schema,
    read_attributes_schema,
)
from hexgate.manifest.models import (
    MAX_ATTRIBUTE_DESCRIPTION_CHARS,
    MAX_ATTRIBUTE_ENUM_VALUES,
    MAX_CONTEXT_ATTRIBUTES,
    AgentManifest,
    AttributeSpec,
    AttributesSchema,
)

NO_CONTRACT_DIGEST = "4d000f2067750c1299f7a03ee6a794bebf8edb7e4d6f70bc3d6d4621e855e912"


class CallerAttributes(BaseModel):
    department: Literal["finance", "hr"] = Field(description="Org unit")
    clearance_level: int
    region: str | None = None


def _openai_agent():
    from agents import Agent

    return Agent(name="test-agent", instructions="A test agent", tools=[])


def _google_agent():
    from google.adk.agents import LlmAgent

    return LlmAgent(name="g_agent", model="gemini-2.0-flash")


def _langgraph_agent():
    from typing import TypedDict

    from langgraph.graph import END, START, StateGraph

    class _S(TypedDict):
        x: int

    builder = StateGraph(_S)
    builder.add_node("n", lambda s: s)
    builder.add_edge(START, "n")
    builder.add_edge("n", END)
    return builder.compile()


def _pydantic_ai_agent():
    from pydantic_ai import Agent
    from pydantic_ai.models.test import TestModel

    return Agent(TestModel(), name="p-agent")


def _digest(manifest: AgentManifest) -> str:
    """The platform's content hash (agents/service.py compute_manifest_hash)."""
    payload = manifest.model_dump(mode="json", exclude_none=True)
    canonical = json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _pinned_manifest() -> AgentManifest:
    return AgentManifest.model_validate(
        {
            "name": "hash-pin",
            "framework": "openai",
            "tools": [
                {
                    "name": "lookup",
                    "description": "Look up an order",
                    "input_schema": {
                        "properties": {
                            "order_id": {"title": "Order Id", "type": "string"}
                        },
                        "required": ["order_id"],
                    },
                }
            ],
        }
    )


# --- normalization ------------------------------------------------------------


def test_model_fields_map_to_the_four_types() -> None:
    class M(BaseModel):
        name: str
        level: int
        active: bool
        groups: list[str]

    attributes = normalize_attributes_schema(M).attributes
    assert {k: v.type for k, v in attributes.items()} == {
        "name": "string",
        "level": "integer",
        "active": "boolean",
        "groups": "array[string]",
    }
    assert all(spec.required for spec in attributes.values())


def test_bool_is_boolean_not_integer() -> None:
    class M(BaseModel):
        flag: bool

    assert normalize_attributes_schema(M).attributes["flag"].type == "boolean"


def test_literal_of_strings_becomes_an_enum() -> None:
    spec = normalize_attributes_schema(CallerAttributes).attributes["department"]
    assert spec.type == "string"
    assert spec.enum == ["finance", "hr"]


@pytest.mark.parametrize(
    ("annotation", "default", "expected_type"),
    [
        (str | None, ..., "string"),
        (Optional[str], None, "string"),  # noqa: UP045 — the typing.Union spelling
        (list[str], [], "array[string]"),
    ],
)
def test_nullable_or_defaulted_field_is_not_required(
    annotation: Any, default: Any, expected_type: str
) -> None:
    model = create_model("M", value=(annotation, default))
    spec = normalize_attributes_schema(model).attributes["value"]
    assert spec.required is False
    assert spec.type == expected_type


def test_enum_order_does_not_depend_on_the_typing_cache() -> None:
    """``typing`` caches ``Optional[Literal[...]]`` by unordered equality, so an
    earlier spelling elsewhere decides what ``get_args`` returns."""
    _ = Optional[Literal["zeta", "alpha"]]  # noqa: UP045 — the cached spelling
    spec = normalize_attributes_schema(
        {"tier": Optional[Literal["alpha", "zeta"]]}  # noqa: UP045
    ).attributes["tier"]
    assert spec.enum == ["alpha", "zeta"]


def test_description_is_carried() -> None:
    spec = normalize_attributes_schema(CallerAttributes).attributes["department"]
    assert spec.description == "Org unit"


def test_mapping_form_matches_the_model_form() -> None:
    class M(BaseModel):
        department: str
        clearance_level: int
        region: str | None

    from_mapping = normalize_attributes_schema(
        {
            "department": Annotated[str, "org unit"],
            "clearance_level": int,
            "region": str | None,
        }
    )
    assert from_mapping == normalize_attributes_schema(M)
    assert all(spec.description is None for spec in from_mapping.attributes.values())


def test_excluded_field_is_not_declared() -> None:
    class M(BaseModel):
        department: str
        internal_note: str = Field(exclude=True)

    assert list(normalize_attributes_schema(M).attributes) == ["department"]


type _Department = Literal["finance", "hr"]
type _Name = str
_NonEmpty = Annotated[str, StringConstraints(min_length=1)]


@pytest.mark.parametrize(
    ("annotation", "expected"),
    [
        (_NonEmpty | None, AttributeSpec(type="string", required=False)),
        (Optional[_NonEmpty], AttributeSpec(type="string", required=False)),  # noqa: UP045
        (list[_NonEmpty], AttributeSpec(type="array[string]", required=True)),
        (_Name, AttributeSpec(type="string", required=True)),
        (
            _Department,
            AttributeSpec(type="string", required=True, enum=["finance", "hr"]),
        ),
        (
            _Department | None,
            AttributeSpec(type="string", required=False, enum=["finance", "hr"]),
        ),
    ],
    ids=[
        "annotated-or-none",
        "optional-annotated",
        "list-of-annotated",
        "type-alias",
        "literal-alias",
        "literal-alias-or-none",
    ],
)
@pytest.mark.parametrize("form", ["model", "mapping"])
def test_nested_annotated_and_type_aliases_are_unwrapped(
    annotation: Any, expected: AttributeSpec, form: str
) -> None:
    source = (
        create_model("M", value=(annotation, ...))
        if form == "model"
        else {"value": annotation}
    )
    assert normalize_attributes_schema(source).attributes["value"] == expected


@pytest.mark.parametrize(
    "annotation",
    [Annotated[float, "x"] | None, list[Annotated[int, "x"]]],
)
def test_unwrapping_still_rejects_the_underlying_type(annotation: Any) -> None:
    with pytest.raises(TypeError, match="'score'"):
        normalize_attributes_schema({"score": annotation})


@pytest.mark.parametrize("key", ["org-unit", "1st", "dept.name", "", "dept\n"])
def test_key_a_ctx_reference_cannot_name_raises(key: str) -> None:
    with pytest.raises(ValueError, match=re.escape(repr(key))):
        normalize_attributes_schema({key: str})


def test_non_ascii_model_field_name_raises() -> None:
    model = create_model("M", **{"café": (str, ...)})
    with pytest.raises(ValueError, match="café"):
        normalize_attributes_schema(model)


def test_non_string_mapping_key_raises_type_error() -> None:
    with pytest.raises(TypeError, match="keys must be str"):
        normalize_attributes_schema({1: int})


class _Nested(BaseModel):
    x: str


class _DepartmentEnum(StrEnum):
    FINANCE = "finance"
    HR = "hr"


class _Clearance(IntEnum):
    LOW = 1
    HIGH = 3


class _Region(Enum):
    EU = "eu"
    US = "us"


class _Tier(Enum):
    BASIC = 1
    GOLD = 2


class _MixedEnum(Enum):
    A = "a"
    B = 1


_ExtAlias = typing_extensions.TypeAliasType("_ExtAlias", str)


@pytest.mark.parametrize(
    ("annotation", "expected"),
    [
        (
            _DepartmentEnum,
            AttributeSpec(type="string", required=True, enum=["finance", "hr"]),
        ),
        (_Region, AttributeSpec(type="string", required=True, enum=["eu", "us"])),
        (_Clearance, AttributeSpec(type="integer", required=True)),
        (_Tier, AttributeSpec(type="integer", required=True)),
        (Literal[1, 2, 3], AttributeSpec(type="integer", required=True)),
        (Literal[True], AttributeSpec(type="boolean", required=True)),
        (
            Literal["x", None],
            AttributeSpec(type="string", required=False, enum=["x"]),
        ),
        (
            Literal[_DepartmentEnum.HR],
            AttributeSpec(type="string", required=True, enum=["hr"]),
        ),
        (list[Literal["a", "b"]], AttributeSpec(type="array[string]", required=True)),
        (list[_DepartmentEnum], AttributeSpec(type="array[string]", required=True)),
        (set[str], AttributeSpec(type="array[string]", required=True)),
        (frozenset[str], AttributeSpec(type="array[string]", required=True)),
        (tuple[str, ...], AttributeSpec(type="array[string]", required=True)),
        (tuple[str, str], AttributeSpec(type="array[string]", required=True)),
        (Sequence[str], AttributeSpec(type="array[string]", required=True)),
        (_ExtAlias, AttributeSpec(type="string", required=True)),
        (_Clearance | None, AttributeSpec(type="integer", required=False)),
    ],
    ids=lambda value: value if isinstance(value, str) else None,
)
@pytest.mark.parametrize("form", ["model", "mapping"])
def test_shapes_a_model_bag_sends_are_accepted(
    annotation: Any, expected: AttributeSpec, form: str
) -> None:
    source = (
        create_model("M", value=(annotation, ...))
        if form == "model"
        else {"value": annotation}
    )
    assert normalize_attributes_schema(source).attributes["value"] == expected


_PYTHON_TYPES = {
    "string": (str,),
    "integer": (int,),
    "boolean": (bool,),
    "array[string]": (list,),
}


class _EveryShape(BaseModel):
    name: str
    level: int
    active: bool
    groups: list[str]
    department: _DepartmentEnum
    clearance: _Clearance
    tier: _Tier
    region: _Region | None = None
    rank: Literal[1, 2, 3]
    flag: Literal[True]
    stage: Literal["draft", None] = None
    tags: set[str]
    scopes: tuple[str, ...]
    teams: Sequence[str]
    roles: list[Literal["admin", "viewer"]]


def test_one_model_serves_both_the_contract_and_the_attributes_bag() -> None:
    """A model valid as the contract sends what the contract declares.

    Dumps the model by value, as ``HexgateContext(attributes=Model(...))`` does,
    and checks every sent attribute against its declared type.
    """
    schema = normalize_attributes_schema(_EveryShape).attributes
    bag = _EveryShape(
        name="alice",
        level=2,
        active=True,
        groups=["a"],
        department=_DepartmentEnum.HR,
        clearance=_Clearance.HIGH,
        tier=_Tier.GOLD,
        region=_Region.EU,
        rank=2,
        flag=True,
        stage="draft",
        tags={"t"},
        scopes=("s",),
        teams=["x"],
        roles=["admin"],
    )

    sent = HexgateContext(
        user_id="alice", attributes=bag.model_dump(mode="json", exclude_none=True)
    ).attributes

    assert sent.keys() == schema.keys()
    for key, value in sent.items():
        spec = schema[key]
        assert isinstance(value, _PYTHON_TYPES[spec.type]), key
        assert spec.type != "integer" or not isinstance(value, bool), key
        assert spec.enum is None or value in spec.enum, key


@pytest.mark.parametrize(
    "annotation",
    [
        float,
        dict[str, str],
        _Nested,
        list[int],
        set[int],
        tuple[str, int],
        list,
        str | int,
        Literal[1, "a"],
        Literal[None],
        _MixedEnum,
        Any,
    ],
)
def test_rejected_annotations_raise_type_error(annotation: Any) -> None:
    with pytest.raises(TypeError, match="'score'"):
        normalize_attributes_schema({"score": annotation})


@pytest.mark.parametrize(
    "source", [CallerAttributes(department="hr", clearance_level=1), 3]
)
def test_unsupported_source_raises_type_error(source: Any) -> None:
    with pytest.raises(TypeError, match="attributes_schema"):
        normalize_attributes_schema(source)


def test_normalize_is_idempotent() -> None:
    once = normalize_attributes_schema(CallerAttributes)
    assert normalize_attributes_schema(once) == once


def test_built_schema_gets_the_key_check() -> None:
    built = AttributesSchema(
        attributes={"org-unit": AttributeSpec(type="string", required=True)}
    )
    with pytest.raises(ValueError, match="org-unit"):
        normalize_attributes_schema(built)


def test_built_schema_gets_the_key_cap() -> None:
    spec = AttributeSpec(type="string", required=True)
    built = AttributesSchema(
        attributes={f"k{i}": spec for i in range(MAX_CONTEXT_ATTRIBUTES + 1)}
    )
    with pytest.raises(ValueError, match="cap"):
        normalize_attributes_schema(built)


def test_built_schema_gets_the_description_cap() -> None:
    long = "x" * (MAX_ATTRIBUTE_DESCRIPTION_CHARS + 1)
    built = AttributesSchema(
        attributes={
            "note": AttributeSpec(type="string", required=True, description=long)
        }
    )
    description = normalize_attributes_schema(built).attributes["note"].description
    assert description is not None
    assert len(description) == MAX_ATTRIBUTE_DESCRIPTION_CHARS


def test_attach_checks_a_built_schema() -> None:
    built = AttributesSchema(
        attributes={"org-unit": AttributeSpec(type="string", required=True)}
    )
    agent = _openai_agent()
    with pytest.raises(ValueError, match="org-unit"):
        attach_attributes_schema(agent, built)
    assert read_attributes_schema(agent) is None


def test_empty_model_is_an_empty_schema_not_none() -> None:
    class Empty(BaseModel):
        pass

    empty = AttributesSchema(attributes={})
    assert normalize_attributes_schema(Empty) == empty
    assert normalize_attributes_schema({}) == empty
    manifest = create_manifest(attach_attributes_schema(_openai_agent(), {}))
    assert manifest.attributes_schema == empty


def test_too_many_keys_raises() -> None:
    model = create_model(
        "Wide", **{f"k{i}": (str, ...) for i in range(MAX_CONTEXT_ATTRIBUTES + 1)}
    )
    with pytest.raises(ValueError, match="cap"):
        normalize_attributes_schema(model)


def test_long_description_is_truncated_with_marker(
    caplog: pytest.LogCaptureFixture,
) -> None:
    model = create_model(
        "Long",
        note=(str, Field(description="x" * (MAX_ATTRIBUTE_DESCRIPTION_CHARS + 50))),
    )
    with caplog.at_level(logging.WARNING):
        description = normalize_attributes_schema(model).attributes["note"].description
    assert description is not None
    assert len(description) == MAX_ATTRIBUTE_DESCRIPTION_CHARS
    assert description.endswith("…")
    assert any("description" in r.message for r in caplog.records)


def test_oversized_enum_is_dropped_not_truncated(
    caplog: pytest.LogCaptureFixture,
) -> None:
    values = tuple(f"v{i}" for i in range(MAX_ATTRIBUTE_ENUM_VALUES + 5))
    model = create_model("Countries", country=(Literal[values], ...))
    with caplog.at_level(logging.WARNING):
        spec = normalize_attributes_schema(model).attributes["country"]
    assert spec == AttributeSpec(type="string", required=True)
    assert any(
        "attributes_schema Countries" in r.message and "'country'" in r.message
        for r in caplog.records
    )


# --- the stamp ----------------------------------------------------------------


@pytest.mark.parametrize(
    "build",
    [_openai_agent, _google_agent, _langgraph_agent, _pydantic_ai_agent],
    ids=["openai", "google", "langgraph", "pydantic-ai"],
)
def test_attach_and_read_roundtrip(build: Any) -> None:
    agent = build()
    assert attach_attributes_schema(agent, CallerAttributes) is agent
    assert read_attributes_schema(agent) == normalize_attributes_schema(
        CallerAttributes
    )
    if build is _google_agent:
        assert ATTRIBUTES_SCHEMA_ATTR not in agent.model_dump()


def test_attach_none_is_a_noop() -> None:
    agent = _openai_agent()
    assert attach_attributes_schema(agent, None) is agent
    assert read_attributes_schema(agent) is None


def test_attach_bad_type_raises_before_stamping() -> None:
    agent = _openai_agent()
    with pytest.raises(TypeError):
        attach_attributes_schema(agent, {"score": float})
    assert read_attributes_schema(agent) is None


def test_attach_refused_warns_and_returns_agent(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class Slotted:
        __slots__ = ()

    agent = Slotted()
    with caplog.at_level(logging.WARNING):
        assert attach_attributes_schema(agent, CallerAttributes) is agent
    assert read_attributes_schema(agent) is None
    assert any("could not attach" in r.message for r in caplog.records)


# --- create_manifest ----------------------------------------------------------


def test_manifest_has_no_contract_by_default() -> None:
    manifest = create_manifest(_openai_agent())
    assert manifest.attributes_schema is None
    assert "attributes_schema" not in manifest.model_dump(exclude_none=True)


def test_create_manifest_reads_the_stamp() -> None:
    agent = attach_attributes_schema(_openai_agent(), CallerAttributes)
    manifest = create_manifest(agent)
    assert manifest.attributes_schema == normalize_attributes_schema(CallerAttributes)


def test_clone_preserves_the_attributes_schema() -> None:
    agent = attach_attributes_schema(_openai_agent(), CallerAttributes)
    expected = normalize_attributes_schema(CallerAttributes)

    clone = agent.clone(instructions="y")

    assert read_attributes_schema(clone) == expected
    assert read_attributes_schema(clone.clone()) == expected
    assert create_manifest(clone).attributes_schema == expected


def test_clone_keeps_both_the_guards_and_the_attributes_schema() -> None:
    from hexgate.guards.attach import attach_guards, read_guards

    guard = object()
    agent = attach_guards(_openai_agent(), [guard])
    attach_attributes_schema(agent, CallerAttributes)

    for clone in (agent.clone(), agent.clone().clone()):
        assert read_guards(clone) == (guard,)
        assert read_attributes_schema(clone) == normalize_attributes_schema(
            CallerAttributes
        )


def test_langgraph_with_config_preserves_the_attributes_schema() -> None:
    app = attach_attributes_schema(_langgraph_agent(), CallerAttributes)

    configured = app.with_config(recursion_limit=5)

    assert configured.config["recursion_limit"] == 5
    assert read_attributes_schema(configured) == normalize_attributes_schema(
        CallerAttributes
    )
    assert read_attributes_schema(configured.with_config(tags=["t"])) is not None


def test_override_wins_over_the_stamp_with_a_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    agent = attach_attributes_schema(_openai_agent(), CallerAttributes)
    override = {"tenant": str}

    with caplog.at_level(logging.WARNING):
        manifest = create_manifest(agent, attributes_schema=override)
    assert manifest.attributes_schema == AttributesSchema(
        attributes={"tenant": AttributeSpec(type="string", required=True)}
    )
    assert any(
        "differs" in r.message and "test-agent" in r.message for r in caplog.records
    )

    caplog.clear()
    with caplog.at_level(logging.WARNING):
        create_manifest(agent, attributes_schema=CallerAttributes)
    assert not any("differs" in r.message for r in caplog.records)


def test_manifest_hash_unchanged_without_a_contract() -> None:
    """An agent with no contract hashes exactly as it did before the field existed.

    If not, every registered agent mints a new version on SDK upgrade.
    """
    assert _digest(_pinned_manifest()) == NO_CONTRACT_DIGEST


def test_a_declared_contract_changes_the_hash() -> None:
    """Adopting a contract mints one new agent version, by design."""
    manifest = _pinned_manifest()
    manifest.attributes_schema = normalize_attributes_schema(CallerAttributes)
    assert _digest(manifest) != NO_CONTRACT_DIGEST
