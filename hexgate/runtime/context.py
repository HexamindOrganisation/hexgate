"""Execution-time context — :class:`HexgateContext` (per-invocation scope,
read via :func:`get_current_context` by all SDK adapters) and
:class:`ToolUseContext` (per-tool meta-argument carrying Biscuit-extracted
facts).
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar, Token
from dataclasses import dataclass
from enum import Enum
from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    RootModel,
    field_validator,
)

from hexgate.runtime.workspace import Workspace


@dataclass(slots=True)
class ToolUseContext:
    """Runtime context injected into tools as a hidden meta-argument.

    ``biscuit_facts`` carries the single-arity facts the SDK extracted from
    a verified Biscuit envelope — ``user``, ``scope``, numeric limits, etc.
    The policy engine reads them through this context so callers don't have
    to thread facts down to each tool by hand. ``None`` means *no token
    facts present* (local-only flows); ``{}`` means *facts checked but
    nothing extracted*.
    """

    workspace: Workspace | None = None
    agent_name: str | None = None
    biscuit_facts: dict[str, list[str | int]] | None = None


_CURRENT_TOOL_USE_CONTEXT: ContextVar[ToolUseContext | None] = ContextVar(
    "hexgate_tool_use_context",
    default=None,
)


def get_current_tool_use_context() -> ToolUseContext | None:
    """Return the current runtime tool context, when one is active."""
    return _CURRENT_TOOL_USE_CONTEXT.get()


def set_current_tool_use_context(
    context: ToolUseContext,
) -> Token[ToolUseContext | None]:
    """Install a tool-use context for the current execution flow."""
    return _CURRENT_TOOL_USE_CONTEXT.set(context)


def reset_current_tool_use_context(token: Token[ToolUseContext | None]) -> None:
    """Restore the previous tool-use context after a run completes."""
    _CURRENT_TOOL_USE_CONTEXT.reset(token)


ContextAttributeValue = str | int | bool | list[str]
_SEQUENCE_TYPES = (list, tuple, set, frozenset)


def _enum_values(value: Any) -> Any:
    """Replace enum members with their values, so ``Clearance.LOW`` reaches policy as ``1``,
    not as the ``'1'`` the ``str`` branch of :data:`ContextAttributeValue` would coerce it to."""
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, _SEQUENCE_TYPES):
        return [_enum_values(item) for item in value]
    return value


class HexgateContext(BaseModel):
    """Request-scoped invocation context — async context manager.

    Binds an agent invocation to a caller for the duration of a block. The
    runtime checks for an active context on each invocation, lazily mints a
    per-request Biscuit (signed by the platform-bound
    :class:`~hexgate.cloud.HexgateClient`), and selects a policy per role in
    ``user_roles``. The policy's per-tool ``constraints`` then evaluate
    against each call's arguments. Four distinct jobs live here, deliberately
    named:

    * identity / audit    -> ``user_id`` / ``session_id``
    * policy selection     -> ``user_roles`` (every role is evaluated; access is
      granted iff any of them grants it)
    * token lifetime       -> ``ttl_seconds`` (feeds attenuation, never policy)
    * ABAC filter surface  -> ``attributes`` (a dict, or a Pydantic model dumped to
      one; feeds the ``ctx.*`` constraint namespace; untrusted/spoofable — same trust
      tier as ``user_roles``, since both are read from this contextvar rather than a
      verified token. A future signed tier will let declared keys be token-verified.)

    Two invocation styles, same machinery underneath:

    * Ambient (FastAPI-friendly)::

          async with HexgateContext(user_id="alice", user_roles=["billing"]):
              async for event in stream_agent(agent, handler, input):
                  ...

    * Explicit (when contextvar inheritance is unreliable, e.g. you spawn
      a task without copying context)::

          ctx = ToolUseContext(biscuit_facts={"user": ["alice"]})
          async for event in stream_agent(
              agent, handler, input, tool_use_context=ctx
          ):
              ...

    The class is intentionally async-only — ``__aenter__`` / ``__aexit__``
    are cheap today but reserved for I/O later (audit emission on exit,
    KMS-backed signing on enter, JWKS freshness check, etc.). Sync callers
    can still wrap with ``asyncio.run(...)``.
    """

    model_config = ConfigDict(validate_assignment=True)

    user_id: str
    user_roles: list[str] = Field(
        default_factory=list,
        description=(
            "The roles of the end user invoking the agent. Every role is "
            "evaluated and the most permissive outcome wins. Empty selects the "
            "default policy."
        ),
    )
    session_id: str | None = None
    ttl_seconds: int | None = None
    attributes: dict[str, ContextAttributeValue] = Field(
        default_factory=dict,
        description=(
            "Caller attributes for ABAC ctx.* filtering: a dict, or a Pydantic model "
            "dumped to one on construction or assignment. Untrusted (spoofable, same tier as "
            "user_roles) until the signed tier verifies them."
        ),
    )

    @field_validator("attributes", mode="before")
    @classmethod
    def _dump_attributes_model(cls, value: Any) -> Any:
        """A model bag is reduced to the dict a plain bag would give: declared fields only,
        keyed by field name, with ``None``-valued fields dropped and enum members as values."""
        if isinstance(value, RootModel):
            raise ValueError(
                f"{type(value).__name__} is a RootModel, which declares no attribute fields; "
                "pass a BaseModel with one field per attribute, or a dict"
            )
        if isinstance(value, BaseModel):
            dumped = value.model_dump(
                by_alias=False,
                exclude_none=True,
                include=set(type(value).model_fields),
            )
            return {key: _enum_values(item) for key, item in dumped.items()}
        return value

    # Stack of shadowed values (supports nested scopes). We save/restore via
    # set() rather than reset(token): async-generator finalizers run __aexit__
    # in a different Context, where a token reset would raise — set() doesn't.
    _saved: list["HexgateContext | None"] = PrivateAttr(default_factory=list)

    async def __aenter__(self) -> "HexgateContext":
        self._saved.append(_CURRENT_CONTEXT.get())
        _CURRENT_CONTEXT.set(self)
        return self

    async def __aexit__(self, *_: object) -> None:
        if self._saved:
            _CURRENT_CONTEXT.set(self._saved.pop())

    @contextmanager
    def sync_scope(self) -> Iterator["HexgateContext"]:
        """Sync mirror of ``async with self`` for sync entry points."""
        self._saved.append(_CURRENT_CONTEXT.get())
        _CURRENT_CONTEXT.set(self)
        try:
            yield self
        finally:
            if self._saved:
                _CURRENT_CONTEXT.set(self._saved.pop())


_CURRENT_CONTEXT: ContextVar[HexgateContext | None] = ContextVar(
    "hexgate_current_context",
    default=None,
)


def get_current_context() -> HexgateContext | None:
    """Return the active :class:`HexgateContext` for this flow, if any."""
    return _CURRENT_CONTEXT.get()
