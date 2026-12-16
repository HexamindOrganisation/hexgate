"""The caller-attributes contract: normalize it and carry it on the agent object.

Mirrors ``hexgate.guards.attach``: the contract is stamped on the agent under a
private attribute so ``hexgate register`` / ``hexgate serve``, which only hold
the loaded object, still declare it.
"""

from __future__ import annotations

import logging
import types
import typing
from collections.abc import Mapping, Sequence
from enum import Enum
from typing import Annotated, Literal, NamedTuple, get_args, get_origin

import typing_extensions
from pydantic import BaseModel

from hexgate.guards.attach import preserve_stamp_across_copies
from hexgate.manifest.models import (
    MAX_ATTRIBUTE_DESCRIPTION_CHARS,
    MAX_ATTRIBUTE_ENUM_VALUES,
    MAX_CONTEXT_ATTRIBUTES,
    AttributeSpec,
    AttributesSchema,
    AttributeType,
)
from hexgate.security.constraints import _IDENT_RE as CTX_KEY_RE

AttributesSchemaSource = type[BaseModel] | Mapping[str, object] | AttributesSchema

ATTRIBUTES_SCHEMA_ATTR = "_hexgate_attributes_schema"

_STRING: AttributeType = "string"
_INTEGER: AttributeType = "integer"
_BOOLEAN: AttributeType = "boolean"
_STRING_ARRAY: AttributeType = "array[string]"
_SCALAR_TYPES: Mapping[type, AttributeType] = {
    str: _STRING,
    int: _INTEGER,
    bool: _BOOLEAN,
}
# Containers a model dump sends as a list, so ctx.* reads them as list[str].
_SEQUENCE_ORIGINS = frozenset({list, set, frozenset, tuple, Sequence})
_ALIAS_TYPES = (typing.TypeAliasType, typing_extensions.TypeAliasType)
_DESCRIPTION_MARKER = "…"
_ACCEPTED_SHAPES = (
    "str, int, bool, a Literal or Enum of one of those, a list, set or tuple of "
    "strings, or one of these | None"
)

_log = logging.getLogger(__name__)

_Classified = tuple[AttributeType, list[str] | None]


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
    keys. Keys are field names, never aliases. A built schema goes through the
    same key check and caps, which an already-normalized one passes unchanged.
    """
    specs = _specs_of(source)
    origin = _origin_of(source)
    if len(specs) > MAX_CONTEXT_ATTRIBUTES:
        raise ValueError(
            f"attributes_schema: {len(specs)} attributes exceeds the "
            f"{MAX_CONTEXT_ATTRIBUTES} cap"
        )
    for key in specs:
        _check_key(key)
    return AttributesSchema(
        attributes={key: _capped(origin, key, spec) for key, spec in specs.items()}
    )


def _origin_of(source: object) -> str:
    """The model (or container type) a warning names, since it has no agent yet."""
    return source.__name__ if isinstance(source, type) else type(source).__name__


def _specs_of(source: object) -> dict[str, AttributeSpec]:
    if isinstance(source, AttributesSchema):
        return dict(source.attributes)
    return {entry.key: _to_spec(entry) for entry in _entries_of(source)}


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
        enum=shape.enum,
        description=entry.description,
    )


def _capped(origin: str, key: str, spec: AttributeSpec) -> AttributeSpec:
    enum = _cap_enum(origin, key, spec.enum)
    description = _cap_description(origin, key, spec.description)
    if enum == spec.enum and description == spec.description:
        return spec
    return spec.model_copy(update={"enum": enum, "description": description})


def _shape_of(key: str, annotation: object) -> _Shape:
    base, nullable = _strip_none(key, _unwrap(annotation))
    base, literal_none = _strip_literal_none(_unwrap(base))
    classified = _classify(base)
    if classified is None:
        raise _unsupported(key, base)
    attribute_type, enum = classified
    return _Shape(type=attribute_type, enum=enum, nullable=nullable or literal_none)


def _unwrap(annotation: object) -> object:
    """Strip ``Annotated`` metadata and PEP 695 aliases, which Pydantic leaves nested."""
    while True:
        if isinstance(annotation, _ALIAS_TYPES):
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


def _strip_literal_none(annotation: object) -> tuple[object, bool]:
    """``Literal["a", None]`` is ``Literal["a"] | None``."""
    if get_origin(annotation) is not Literal:
        return annotation, False
    values = tuple(value for value in get_args(annotation) if value is not None)
    if not values or len(values) == len(get_args(annotation)):
        return annotation, False
    return Literal[values], True


def _classify(annotation: object) -> _Classified | None:
    """The attribute type (and string enum) of ``annotation``, or ``None`` if unsupported."""
    if isinstance(annotation, type):
        if annotation in _SCALAR_TYPES:
            return _SCALAR_TYPES[annotation], None
        if issubclass(annotation, Enum):
            return _closed_set_type([member.value for member in annotation])
    origin = get_origin(annotation)
    args = get_args(annotation)
    if origin is Literal:
        return _closed_set_type(list(args))
    if origin in _SEQUENCE_ORIGINS and _holds_strings(origin, args):
        return _STRING_ARRAY, None
    return None


def _closed_set_type(values: list[object]) -> _Classified | None:
    """Enum members count by ``.value``; only a set of strings is kept as an enum."""
    plain = [value.value if isinstance(value, Enum) else value for value in values]
    if not plain:
        return None
    if all(isinstance(value, str) for value in plain):
        return _STRING, sorted(set(plain))
    if all(isinstance(value, bool) for value in plain):
        return _BOOLEAN, None
    if all(isinstance(value, int) and not isinstance(value, bool) for value in plain):
        return _INTEGER, None
    return None


def _holds_strings(origin: object, args: tuple[object, ...]) -> bool:
    items = [arg for arg in args if arg is not Ellipsis] if origin is tuple else args
    return bool(items) and all(_is_string(item) for item in items)


def _is_string(annotation: object) -> bool:
    classified = _classify(_unwrap(annotation))
    return classified is not None and classified[0] == _STRING


def _unsupported(key: str, annotation: object) -> TypeError:
    shown = annotation.__name__ if isinstance(annotation, type) else repr(annotation)
    return TypeError(
        f"attributes_schema: {key!r} is {shown}; a ctx.* attribute must be "
        f"{_ACCEPTED_SHAPES}"
    )


def _cap_enum(origin: str, key: str, enum: list[str] | None) -> list[str] | None:
    """Drops an oversized enum whole: a truncated one would mark valid values invalid."""
    if enum is None or len(enum) <= MAX_ATTRIBUTE_ENUM_VALUES:
        return enum
    _log.warning(
        "attributes_schema %s: %r lists %d allowed values, over the %d cap; "
        "declaring it without them",
        origin,
        key,
        len(enum),
        MAX_ATTRIBUTE_ENUM_VALUES,
    )
    return None


def _cap_description(origin: str, key: str, description: str | None) -> str | None:
    if description is None or len(description) <= MAX_ATTRIBUTE_DESCRIPTION_CHARS:
        return description
    _log.warning(
        "attributes_schema %s: description of %r exceeds %d characters; truncating",
        origin,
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
    preserve_stamp_across_copies(agent, ATTRIBUTES_SCHEMA_ATTR, schema)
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
