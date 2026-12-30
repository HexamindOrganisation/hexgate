"""Decoded OTLP span → validated platform event.

The wire contract lives in hexgate.tracing.semconv (shared with the future
SDK emitter). Dispatch is by instrumentation scope name; the platform's
Pydantic models (schemas.py) are the validation layer, so for the scopes that
also have an HTTP ingest the enricher accepts exactly what that ingest accepts
(messages have no HTTP path — OTLP is their only way in). Type coercion lives in
coerce.py; redaction/byte caps in enforcement.py — this module is only the
attribute→field contract for each scope.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from opentelemetry.proto.trace.v1.trace_pb2 import Span
from pydantic import ValidationError

from hexgate.tracing import semconv
from hexgate_api.jobs.enricher.coerce import (
    SpanRejected,
    as_int,
    as_json_dict,
    as_json_value,
    as_str,
    as_str_list,
    required,
)
from hexgate_api.jobs.enricher.decode import attrs_dict
from hexgate_api.jobs.enricher.enforcement import (
    capped_arguments,
    capped_attributes,
    capped_hint,
    capped_input_messages,
    capped_output_messages,
    capped_system_instructions,
    capped_violations,
)
from hexgate_api.query_scope import EventOutOfWindow, validate_event_window
from hexgate_api.schemas import (
    AgentRunEvent,
    BanEnforcementEvent,
    DecisionEvent,
    LlmInvocationEvent,
    LlmMessageEvent,
)

_log = logging.getLogger(__name__)

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

# A scope belongs here only once the consumer has a bucket and an insert for
# its event type: consumer.py buckets by exact type and commits the offset
# after the inserts, so a scope accepted before that would be validated and
# then dropped with no DLQ record. Anything not listed is a loud unknown_scope.
KNOWN_SCOPES = (
    semconv.SCOPE_AUDIT,
    semconv.SCOPE_USAGE,
    semconv.SCOPE_BANS,
    semconv.SCOPE_MESSAGES,
    semconv.SCOPE_RUNS,
)

Event = (
    DecisionEvent
    | LlmInvocationEvent
    | BanEnforcementEvent
    | LlmMessageEvent
    | AgentRunEvent
)


def _envelope(
    span: Span, attrs: dict[str, Any], resource_attrs: dict[str, Any], scope: str
) -> dict[str, Any]:
    """The AuditEnvelope fields shared by every event type."""
    if span.start_time_unix_nano <= 0:
        raise SpanRejected(
            "span start_time_unix_nano is unset", error_class="validation", scope=scope
        )
    # Integer arithmetic, not fromtimestamp(ns / 1e9): the float loses
    # precision past ~µs and the storage column is DateTime64(3).
    occurred_at = _EPOCH + timedelta(microseconds=span.start_time_unix_nano // 1_000)
    agent_name = as_str(
        attrs.get(semconv.AGENT_NAME)
        or resource_attrs.get(semconv.AGENT_NAME)
        or resource_attrs.get("service.name")
    )
    if not agent_name:
        raise SpanRejected(
            f"missing required attribute {semconv.AGENT_NAME}",
            error_class="validation",
            scope=scope,
        )
    return {
        "event_id": as_str(required(attrs, semconv.EVENT_ID, scope=scope)),
        "occurred_at": occurred_at,
        "agent_name": agent_name,
        "session_id": as_str(attrs.get(semconv.SESSION_ID)),
        "user_id": as_str(attrs.get(semconv.USER_ID)),
    }


def _decision_fields(attrs: dict[str, Any], scope: str) -> dict[str, Any]:
    return {
        "tool_name": as_str(required(attrs, semconv.TOOL_NAME, scope=scope)),
        "outcome": as_str(required(attrs, semconv.OUTCOME, scope=scope)),
        "user_roles": as_str_list(
            attrs.get(semconv.USER_ROLES), key=semconv.USER_ROLES, scope=scope
        ),
        "deciding_role": as_str(attrs.get(semconv.DECIDING_ROLE)),
        "error_type": as_str(attrs.get(semconv.ERROR_TYPE)),
        # Absent unless a guard halted the call: as_str maps that to "".
        "halted_by": as_str(attrs.get(semconv.HALTED_BY)),
        "guard_position": as_str(attrs.get(semconv.GUARD_POSITION)),
        "reason": as_str(attrs.get(semconv.REASON)),
        # Redaction/caps happen here, before validation, so an over-long
        # violations list is bounded rather than rejected, and the batch
        # inserts downstream can trust every event as final.
        "violations": capped_violations(
            as_str_list(
                attrs.get(semconv.VIOLATIONS), key=semconv.VIOLATIONS, scope=scope
            )
        ),
        "hint": capped_hint(
            as_json_dict(attrs.get(semconv.HINT), key=semconv.HINT, scope=scope)
        ),
        "arguments": capped_arguments(
            as_json_dict(
                attrs.get(semconv.ARGUMENTS), key=semconv.ARGUMENTS, scope=scope
            )
        ),
        "attributes": capped_attributes(
            as_json_dict(
                attrs.get(semconv.ATTRIBUTES), key=semconv.ATTRIBUTES, scope=scope
            )
        ),
        **_run_fields(attrs, scope),
    }


# Counter attribute → DecisionEvent field. run_id is handled apart: it is the
# one nullable field of the group, and the only one a foreign emitter is likely
# to omit wholesale.
_RUN_COUNTERS = {
    semconv.RUN_TOOL_CALLS: "run_tool_calls",
    semconv.RUN_LLM_CALLS: "run_llm_calls",
    semconv.RUN_DENIALS: "run_denials",
    semconv.RUN_TOTAL_TOKENS: "run_total_tokens",
    semconv.RUN_ELAPSED_MS: "run_elapsed_ms",
}


def _run_fields(attrs: dict[str, Any], scope: str) -> dict[str, Any]:
    """Run attribution, absent-tolerant: a span from an emitter that predates
    the run namespace maps to the model's zero defaults rather than a rejection.

    ``run_id`` stays ``None`` when the attribute is missing — the SDK omits it
    outside a run scope, and the platform substitutes the zero UUID at insert.
    """
    fields: dict[str, Any] = {
        field: as_int(attrs[key], key=key, scope=scope)
        for key, field in _RUN_COUNTERS.items()
        if key in attrs
    }
    fields["run_id"] = as_str(attrs.get(semconv.RUN_ID)) or None
    return fields


def _usage_fields(attrs: dict[str, Any], span: Span, scope: str) -> dict[str, Any]:
    latency = attrs.get(semconv.LATENCY_MS)
    if latency is None:
        # Point-in-time emitters set start == end; a real duration is a usable
        # fallback for foreign emitters that only timed the span.
        elapsed_ns = span.end_time_unix_nano - span.start_time_unix_nano
        latency = elapsed_ns // 1_000_000 if elapsed_ns > 0 else 0
    fields = {
        "model": as_str(required(attrs, semconv.GEN_AI_REQUEST_MODEL, scope=scope)),
        "input_tokens": as_int(
            required(attrs, semconv.GEN_AI_USAGE_INPUT_TOKENS, scope=scope),
            key=semconv.GEN_AI_USAGE_INPUT_TOKENS,
            scope=scope,
        ),
        "output_tokens": as_int(
            required(attrs, semconv.GEN_AI_USAGE_OUTPUT_TOKENS, scope=scope),
            key=semconv.GEN_AI_USAGE_OUTPUT_TOKENS,
            scope=scope,
        ),
        "latency_ms": as_int(latency, key=semconv.LATENCY_MS, scope=scope),
        "error_code": as_str(attrs.get(semconv.ERROR_CODE)),
        # Same nullable contract as the decision scope: absent, never "".
        "run_id": as_str(attrs.get(semconv.RUN_ID)) or None,
    }
    status = attrs.get(semconv.STATUS)
    if status is not None:  # absent → the model's "success" default
        fields["status"] = as_str(status)
    return fields


def _message_fields(attrs: dict[str, Any], scope: str) -> dict[str, Any]:
    """LLM message content: the ``gen_ai.*`` trio as JSON, capped here before
    validation so an over-cap prompt is stored short rather than rejected.

    ``truncated`` is the SDK's flag OR'd with this side's own cuts — a row
    marked untouched must really be the whole message. The two bool flags are
    handed to the model raw: Pydantic already coerces a bool attribute, and an
    absent one takes the model's False default.
    """
    input_messages, input_cut = capped_input_messages(
        as_json_value(
            required(attrs, semconv.GEN_AI_INPUT_MESSAGES, scope=scope),
            key=semconv.GEN_AI_INPUT_MESSAGES,
            scope=scope,
        )
    )
    output_messages, output_cut = capped_output_messages(
        as_json_value(
            required(attrs, semconv.GEN_AI_OUTPUT_MESSAGES, scope=scope),
            key=semconv.GEN_AI_OUTPUT_MESSAGES,
            scope=scope,
        )
    )
    system_instructions, system_cut = capped_system_instructions(
        as_json_value(
            attrs.get(semconv.GEN_AI_SYSTEM_INSTRUCTIONS),
            key=semconv.GEN_AI_SYSTEM_INSTRUCTIONS,
            scope=scope,
        )
    )
    return {
        "model": as_str(required(attrs, semconv.GEN_AI_REQUEST_MODEL, scope=scope)),
        "turn_key": as_str(required(attrs, semconv.TURN_KEY, scope=scope)),
        "message_seq": as_int(
            required(attrs, semconv.MESSAGE_SEQ, scope=scope),
            key=semconv.MESSAGE_SEQ,
            scope=scope,
        ),
        "resynced": attrs.get(semconv.RESYNCED, False),
        "truncated": True
        if input_cut or output_cut or system_cut
        else attrs.get(semconv.TRUNCATED, False),
        "input_messages": input_messages,
        "output_messages": output_messages,
        "system_instructions": system_instructions,
        # Same nullable contract as the other scopes: absent, never "".
        "run_id": as_str(attrs.get(semconv.RUN_ID)) or None,
    }


def _run_start_fields(attrs: dict[str, Any], scope: str) -> dict[str, Any]:
    # Required here, unlike _run_fields: a run-start span outside a run is malformed.
    return {"run_id": as_str(required(attrs, semconv.RUN_ID, scope=scope))}


def _ban_fields(attrs: dict[str, Any], scope: str) -> dict[str, Any]:
    return {
        "ban_type": as_str(required(attrs, semconv.BAN_TYPE, scope=scope)),
        "ban_id": as_str(required(attrs, semconv.BAN_ID, scope=scope)),
        "reason": as_str(attrs.get(semconv.REASON)),
    }


def map_span(scope_name: str, span: Span, resource_attrs: dict[str, Any]) -> Event:
    """Build the validated event for one span, or raise :class:`SpanRejected`."""
    if scope_name not in KNOWN_SCOPES:
        raise SpanRejected(
            f"unknown instrumentation scope {scope_name!r}",
            error_class="unknown_scope",
            scope=scope_name,
        )
    attrs = attrs_dict(span.attributes)
    payload = _envelope(span, attrs, resource_attrs, scope_name)
    if scope_name == semconv.SCOPE_AUDIT:
        model: type[Event] = DecisionEvent
        payload |= _decision_fields(attrs, scope_name)
    elif scope_name == semconv.SCOPE_USAGE:
        model = LlmInvocationEvent
        payload |= _usage_fields(attrs, span, scope_name)
    elif scope_name == semconv.SCOPE_MESSAGES:
        model = LlmMessageEvent
        payload |= _message_fields(attrs, scope_name)
    elif scope_name == semconv.SCOPE_RUNS:
        model = AgentRunEvent
        payload |= _run_start_fields(attrs, scope_name)
    else:
        model = BanEnforcementEvent
        payload |= _ban_fields(attrs, scope_name)
    try:
        event = model(**payload)
    except ValidationError as exc:
        first = exc.errors()[0]
        raise SpanRejected(
            f"validation failed on {first.get('loc')}: {first.get('msg')}",
            error_class="validation",
            scope=scope_name,
        ) from None
    try:
        validate_event_window(event.occurred_at)
    except EventOutOfWindow as exc:
        raise SpanRejected(
            str(exc), error_class="out_of_window", scope=scope_name
        ) from None
    return event
