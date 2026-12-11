"""The caller-attributes contract: normalize it and carry it on the agent object.

Mirrors ``hexgate.guards.attach``: the contract is stamped on the agent under a
private attribute so ``hexgate register`` / ``hexgate serve``, which only hold
the loaded object, still declare it.
"""

from __future__ import annotations

import logging
import types
import typing
from collections.abc import Mapping
from typing import Annotated, Literal, NamedTuple, get_args, get_origin

from pydantic import BaseModel

from hexgate.manifest.models import (
    MAX_ATTRIBUTE_DESCRIPTION_CHARS,
    MAX_ATTRIBUTE_ENUM_VALUES,
    MAX_CONTEXT_ATTRIBUTES,
    AttributeSpec,
    AttributesSchema,
    AttributeType,
    _truncate,
)
from hexgate.security.constraints import _IDENT_RE as CTX_KEY_RE

AttributesSchemaSource = type[BaseModel] | Mapping[str, object] | AttributesSchema

ATTRIBUTES_SCHEMA_ATTR = "_hexgate_attributes_schema"

_SCALAR_TYPES: Mapping[type, AttributeType] = {
    str: "string",
    int: "integer",
    bool: "boolean",
}
_STRING_ARRAY: AttributeType = "array[string]"
_STRING_ENUM: AttributeType = "string"
_DESCRIPTION_MARKER = "…"
_ACCEPTED_SHAPES = (
    "str, int, bool, list[str], a Literal of strings, or one of these | None"
)

_log = logging.getLogger(__name__)


class _Shape(NamedTuple):
    type: AttributeType
    enum: list[str] | None
    nullable: bool


class _Entry(NamedTuple):
    key: str
    annotation: object
    has_default: bool
    description: str | None


def normalize_attributes_schema(source: AttributesSchemaSource) -> AttributesSchema:
    """Turn a model, a ``dict[str, type]`` or a schema into an :class:`AttributesSchema`.

    Raises ``TypeError`` on a type ``ctx.*`` cannot carry, ``ValueError`` on a
    key no ``ctx.<key>`` reference can name or past :data:`MAX_CONTEXT_ATTRIBUTES`
    keys. Keys are field names, never aliases.
    """
    if isinstance(source, AttributesSchema):
        return source
    entries = _entries_of(source)
    if len(entries) > MAX_CONTEXT_ATTRIBUTES:
        raise ValueError(
            f"attributes_schema: {len(entries)} attributes exceeds the "
            f"{MAX_CONTEXT_ATTRIBUTES} cap"
        )
    for entry in entries:
        _check_key(entry.key)
    return AttributesSchema(attributes={e.key: _to_spec(e) for e in entries})


def _entries_of(source: object) -> list[_Entry]:
    if isinstance(source, type) and issubclass(source, BaseModel):
        return [
            _Entry(
                key=name,
                annotation=field.annotation,
                has_default=not field.is_required(),
                description=field.description,
            )
            for name, field in source.model_fields.items()
            if not field.exclude
        ]
    if isinstance(source, Mapping):
        return [
            _Entry(
                key=_mapping_key(key),
                annotation=annotation,
                has_default=False,
                description=None,
            )
            for key, annotation in source.items()
        ]
    raise TypeError(
        "attributes_schema must be a pydantic model class, a dict of types or an "
        f"AttributesSchema, not {type(source).__name__}"
    )


def _mapping_key(key: object) -> str:
    if not isinstance(key, str):
        raise TypeError(
            f"attributes_schema: key {key!r} is {type(key).__name__}; keys must be str"
        )
    return key


def _check_key(key: str) -> None:
    if not CTX_KEY_RE.fullmatch(key):
        raise ValueError(
            f"attributes_schema: {key!r} cannot be referenced as ctx.<key>; a key "
            "must be a letter or underscore followed by letters, digits or underscores"
        )


def _to_spec(entry: _Entry) -> AttributeSpec:
    shape = _shape_of(entry.key, entry.annotation)
    return AttributeSpec(
        type=shape.type,
        required=not (entry.has_default or shape.nullable),
        enum=(
            _truncate(shape.enum, MAX_ATTRIBUTE_ENUM_VALUES, f"enum of {entry.key!r}")
            if shape.enum is not None
            else None
        ),
        description=_cap_description(entry.key, entry.description),
    )


def _shape_of(key: str, annotation: object) -> _Shape:
    base, nullable = _strip_none(key, _unwrap(annotation))
    attribute_type, enum = _base_type(key, _unwrap(base))
    return _Shape(type=attribute_type, enum=enum, nullable=nullable)


def _unwrap(annotation: object) -> object:
    """Strip ``Annotated`` metadata and PEP 695 aliases, which Pydantic leaves nested."""
    while True:
        if isinstance(annotation, typing.TypeAliasType):
            annotation = annotation.__value__
        elif get_origin(annotation) is Annotated:
            annotation = get_args(annotation)[0]
        else:
            return annotation


def _strip_none(key: str, annotation: object) -> tuple[object, bool]:
    if get_origin(annotation) not in (types.UnionType, typing.Union):
        return annotation, False
    others = [arg for arg in get_args(annotation) if arg is not types.NoneType]
    if len(others) != 1:
        raise _unsupported(key, annotation)
    return others[0], True


def _base_type(key: str, annotation: object) -> tuple[AttributeType, list[str] | None]:
    if isinstance(annotation, type) and annotation in _SCALAR_TYPES:
        return _SCALAR_TYPES[annotation], None
    origin = get_origin(annotation)
    args = get_args(annotation)
    if origin is list and len(args) == 1 and _unwrap(args[0]) is str:
        return _STRING_ARRAY, None
    if origin is Literal and all(isinstance(value, str) for value in args):
        return _STRING_ENUM, sorted(args)
    raise _unsupported(key, annotation)


def _unsupported(key: str, annotation: object) -> TypeError:
    shown = annotation.__name__ if isinstance(annotation, type) else repr(annotation)
    return TypeError(
        f"attributes_schema: {key!r} is {shown}; a ctx.* attribute must be "
        f"{_ACCEPTED_SHAPES}"
    )


def _cap_description(key: str, description: str | None) -> str | None:
    if description is None or len(description) <= MAX_ATTRIBUTE_DESCRIPTION_CHARS:
        return description
    _log.warning(
        "attributes_schema: description of %r exceeds %d characters; truncating",
        key,
        MAX_ATTRIBUTE_DESCRIPTION_CHARS,
    )
    head = description[: MAX_ATTRIBUTE_DESCRIPTION_CHARS - len(_DESCRIPTION_MARKER)]
    return head + _DESCRIPTION_MARKER


def attach_attributes_schema[T](agent: T, source: AttributesSchemaSource | None) -> T:
    """Stamp the normalized contract onto ``agent`` so registration declares it.

    Returns ``agent`` so the call can be chained; ``None`` is a no-op. A type
    ``ctx.*`` cannot carry raises before anything is stamped. If the object
    refuses the attribute, it warns and returns the agent unchanged.
    """
    if source is None:
        return agent
    schema = normalize_attributes_schema(source)
    try:
        setattr(agent, ATTRIBUTES_SCHEMA_ATTR, schema)
    except Exception:  # noqa: BLE001 — a stamp failure must never break construction
        _log.warning(
            "could not attach the attributes schema to a %s; it will not appear "
            "on the registered manifest",
            type(agent).__name__,
        )
    return agent


def read_attributes_schema(agent: object) -> AttributesSchema | None:
    """The contract stamped by :func:`attach_attributes_schema`, or ``None``.

    An empty schema is returned as-is: it means "sends none", not "undeclared".
    """
    schema = getattr(agent, ATTRIBUTES_SCHEMA_ATTR, None)
    return schema if isinstance(schema, AttributesSchema) else None


def resolve_attributes_schema(
    agent: object, override: AttributesSchemaSource | None
) -> AttributesSchema | None:
    """The contract to declare: ``override`` when given, else the agent's stamp.

    Warns when an override differs from the stamp, since the stamp is what the
    code declared.
    """
    stamp = read_attributes_schema(agent)
    if override is None:
        return stamp
    schema = normalize_attributes_schema(override)
    if stamp is not None and stamp != schema:
        _log.warning(
            "the attributes_schema override differs from the one attached to "
            "agent %r; using the override",
            getattr(agent, "name", type(agent).__name__),
        )
    return schema
