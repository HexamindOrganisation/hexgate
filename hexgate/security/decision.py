"""Typed result of evaluating one proposed tool call against a PolicySet.

Also home to :func:`combine_role_verdicts`, the permissive union over a caller's
roles. It sits above both engines rather than inside them, so they stay
single-role and byte-for-byte comparable.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from enum import Enum
from types import MappingProxyType
from typing import Any, Final, Literal, Protocol, runtime_checkable

from hexgate.runtime.agent_usage import UsageScopeKind
from hexgate.security.usage_inputs import NO_USAGE, UsageInputs
from hexgate.tracing import semconv


class DecisionOutcome(str, Enum):
    """Authorization outcome."""

    ALLOW = "allow"
    DENY = "deny"
    NEEDS_APPROVAL = "needs_approval"


@dataclass(frozen=True, slots=True)
class Verdict:
    """Engine-agnostic result of evaluating one tool call.

    What a policy engine knows on its own — the outcome plus any
    structured detail it produced — with none of the host context
    (agent name, role, argument snapshot) that :class:`PolicyEnforcer`
    layers on top when it builds a :class:`Decision`.

    Both engines return this shape so the enforcer never branches on
    which one ran:

      * ``violations`` — raw constraint strings the call failed (WASM
        engine); empty otherwise.
      * ``hint`` — machine-readable file-scope hint on a path denial
        (pydantic engine); ``None`` otherwise.
      * ``failed_constraints`` — source of every constraint the call failed
        (both engines).
    """

    outcome: DecisionOutcome
    reason: str = ""
    violations: tuple[str, ...] = ()
    hint: dict[str, Any] | None = None
    # Source of every constraint the call failed, both engines. Unlike
    # ``violations`` it is never rendered for the model.
    failed_constraints: tuple[str, ...] = ()

    @property
    def allowed(self) -> bool:
        return self.outcome is DecisionOutcome.ALLOW


@runtime_checkable
class PolicyEngine(Protocol):
    """Evaluates one proposed tool call into a :class:`Verdict`.

    Implemented by :class:`~hexgate.security.policy_set.PolicySet` (the
    pydantic engine) and :class:`~hexgate.security.bundle.PolicyBundle`
    (the WASM engine). The two are interchangeable from
    :class:`~hexgate.security.enforcer.PolicyEnforcer`'s point of view —
    it depends on this protocol, not on either concrete type. ``usage``
    carries every cross-run usage root; an engine forwards it whole.
    """

    def evaluate(
        self,
        *,
        role: str | None,
        tool: str,
        args: Mapping[str, Any],
        attributes: Mapping[str, Any] | None = None,
        run: Mapping[str, Any] | None = None,
        usage: UsageInputs = NO_USAGE,
    ) -> Verdict: ...

    def declares_admission(self) -> bool:
        """Whether this policy configures admission anywhere.

        The agent gate's opt-in signal: it fires only when this is true, so an
        agent that never mentions admission is never gated (agent keys are
        otherwise closed-world). A pydantic engine derives it from the resolved
        policy; a WASM bundle reads it from its signed manifest (R-AGENT-002)."""
        ...

    def declares_reach(self) -> bool:
        """Whether this policy configures agent-to-agent reach anywhere.

        The delegation seam's opt-in signal, the reach counterpart to
        :meth:`declares_admission` (consumed once handoff interception lands)."""
        ...

    def declares_tool_reach(self) -> bool:
        """Whether this policy configures agent-as-tool (``via: tool``) reach.

        A finer signal than :meth:`declares_reach`: an adapter that enforces
        handoff reach but not agent-as-tool reach (OpenAI) warns only when this is
        true, so a handoff-only policy is not spammed."""
        ...

    def declares_skills(self) -> bool:
        """Whether this policy configures skills anywhere.

        The skill gate's opt-in signal: an adapter maps a call to a skill key only
        when this is true, so an agent whose policy never mentions skills is never
        skill-gated (skill keys are otherwise closed-world). A pydantic engine
        derives it from the resolved policy; a WASM bundle reads it from its signed
        manifest."""
        ...

    def agent_usage_paths(self) -> frozenset[str]:
        """Every ``agent_usage.*`` path (without the root) this policy references.

        Empty means the enforcer builds no namespace and the process records no
        usage. A pydantic engine derives it from the resolved policy; a WASM bundle
        reads it from its signed manifest, like the ``declares_*`` flags."""
        ...

    def user_usage_paths(self) -> frozenset[str]:
        """Every ``user_usage.*`` path (without the root) this policy references.
        Empty means the enforcer reads no user namespace and counts no user."""
        ...


# Over the platform's ``DecisionEvent.reason`` max_length the audit event is
# rejected outright, losing the record for the calls most worth keeping.
_MAX_REASON_CHARS = 4096


def combine_role_verdicts(
    roles: Sequence[str | None],
    evaluate: Callable[[str | None], Verdict],
) -> tuple[Verdict, str | None]:
    """Permissive union over one caller's roles: ALLOW > NEEDS_APPROVAL > DENY.

    Returns the winning verdict and the role that decided it (``None`` when every
    role denied). ALLOW beats NEEDS_APPROVAL — approval is not sticky, so one
    role granting outright removes another role's gate.

    A single role, or several producing equal denials, returns that verdict
    verbatim. ``roles`` must be non-empty; ``[None]`` means "no roles" and
    selects the ``default`` policy.
    """
    if not roles:
        raise ValueError(
            "combine_role_verdicts needs at least one role; pass [None] to "
            "evaluate the default policy (an empty list would fail open)"
        )

    approval: tuple[Verdict, str | None] | None = None
    denials: list[tuple[str | None, Verdict]] = []

    for role in roles:
        verdict = evaluate(role)
        if verdict.outcome is DecisionOutcome.ALLOW:
            return verdict, role  # short-circuit: the rest are never asked
        if verdict.outcome is DecisionOutcome.NEEDS_APPROVAL:
            approval = approval or (verdict, role)
        else:
            denials.append((role, verdict))

    return approval or (_merge_denials(denials), None)


def _merge_denials(denials: Sequence[tuple[str | None, Verdict]]) -> Verdict:
    """Fold every role's denial into one, so "why?" stays answerable.

    Identical denials collapse to the first verbatim — the common case, since
    unrecognised roles share the ``default`` policy. Otherwise the reason names
    each role's cause and ``violations`` are unioned.

    ``hint`` survives only if unanimous: it promises the scope the caller may
    stay within, so merging two different scopes would state something false.
    """
    if not denials:  # pragma: no cover - callers only merge non-empty denials
        raise ValueError("_merge_denials needs at least one denial")
    verdicts = [verdict for _, verdict in denials]
    first = verdicts[0]
    if all(other == first for other in verdicts[1:]):
        return first

    named = [role for role, _ in denials if role is not None]
    header = f"denied for all roles [{', '.join(named)}]" if named else "denied"
    clauses = [
        f"{role or 'default'}: {verdict.reason}"
        for role, verdict in denials
        if verdict.reason
    ]
    reason = _bounded_reason(header, clauses)

    hint = first.hint if all(v.hint == first.hint for v in verdicts[1:]) else None
    return Verdict(
        outcome=DecisionOutcome.DENY,
        reason=reason,
        violations=_union(verdict.violations for verdict in verdicts),
        hint=hint,
        failed_constraints=_union(verdict.failed_constraints for verdict in verdicts),
    )


def _union(seqs: Iterable[Sequence[str]]) -> tuple[str, ...]:
    """Every distinct item across ``seqs``, in first-seen order."""
    return tuple(dict.fromkeys(item for seq in seqs for item in seq))


def _bounded_reason(header: str, clauses: Sequence[str]) -> str:
    """Join clauses under ``_MAX_REASON_CHARS``, dropping whole ones and saying
    how many — a truncation that hides itself is worse than a short reason."""
    reason = f"{header}: {'; '.join(clauses)}" if clauses else header
    if len(reason) <= _MAX_REASON_CHARS:
        return reason
    kept: list[str] = []
    for clause in clauses:
        candidate = [*kept, clause]
        suffix = f" (+{len(clauses) - len(candidate)} more roles)"
        if len(f"{header}: {'; '.join(candidate)}{suffix}") > _MAX_REASON_CHARS:
            break
        kept.append(clause)
    dropped = len(clauses) - len(kept)
    if not kept:
        return f"{header} (+{dropped} more roles)"[:_MAX_REASON_CHARS]
    return f"{header}: {'; '.join(kept)} (+{dropped} more roles)"


# Outcome → the legacy ``error_type`` tag adapters key off of in rendered
# payloads/messages. ALLOW has no error tag.
_ERROR_TYPE_BY_OUTCOME: dict[DecisionOutcome, str] = {
    DecisionOutcome.DENY: "policy_denied",
    DecisionOutcome.NEEDS_APPROVAL: "approval_required",
}


# ``run.elapsed_seconds`` is a float; the platform column is UInt32 ms.
_MILLISECONDS_PER_SECOND = 1000

# The range the platform's ``DecisionEvent`` validates every run counter against
# (``ge=0, le=UINT32_MAX``, backing a UInt32 ClickHouse column). Duplicated
# rather than imported: the SDK does not depend on the platform package.
_COUNTER_MIN = 0
_COUNTER_MAX = 2**32 - 1


def _as_counter(value: Any) -> int:
    """Coerce one ``run.*`` value into the platform's UInt32 counter range.

    Clamped, not passed through: counters are monotone within a run, so an
    out-of-range value does not cost one row — the validator rejects every
    later decision for that run too, and the DLQ takes the rest of the trail
    with it. A clamped counter misreports; a rejected span loses the record.
    """
    return min(max(int(value), _COUNTER_MIN), _COUNTER_MAX)


@dataclass(frozen=True, slots=True)
class RunAttribution:
    """The run a decision belongs to, in the shape the audit wire wants.

    ``run_id`` is ``""`` outside a run scope, matching ``run_facts.DETACHED``.
    An in-process signal only — the wire field is ``UUID | None``.
    """

    run_id: str = ""
    tool_calls: int = 0
    llm_calls: int = 0
    denials: int = 0
    total_tokens: int = 0
    elapsed_ms: int = 0

    @classmethod
    def from_namespace(cls, run: Mapping[str, Any] | None) -> "RunAttribution":
        """Project the ``run.*`` namespace onto the five persisted counters.

        A subset: the other paths have no column yet. Every counter is clamped
        to the wire's range (see :func:`_as_counter`).
        """
        if not run:
            return DETACHED_RUN
        return cls(
            run_id=str(run.get("id", "")),
            tool_calls=_as_counter(run.get("tool_calls", 0)),
            llm_calls=_as_counter(run.get("llm_calls", 0)),
            denials=_as_counter(run.get("denials", 0)),
            total_tokens=_as_counter(run.get("total_tokens", 0)),
            elapsed_ms=_as_counter(
                float(run.get("elapsed_seconds", 0.0)) * _MILLISECONDS_PER_SECOND
            ),
        )

    def as_span_attributes(self) -> dict[str, Any]:
        """Span attributes for the platform's ``DecisionEvent``.

        ``RUN_ID`` is omitted, never ``""``: OTLP cannot carry null and the
        platform rejects an empty string, losing the whole record.
        """
        attrs: dict[str, Any] = {
            semconv.RUN_TOOL_CALLS: self.tool_calls,
            semconv.RUN_LLM_CALLS: self.llm_calls,
            semconv.RUN_DENIALS: self.denials,
            semconv.RUN_TOTAL_TOKENS: self.total_tokens,
            semconv.RUN_ELAPSED_MS: self.elapsed_ms,
        }
        if self.run_id:
            attrs[semconv.RUN_ID] = self.run_id
        return attrs


# A decision with no run scope behind it. Safe to share: the class is frozen.
DETACHED_RUN: Final[RunAttribution] = RunAttribution()

_NO_USAGE_STATES: Final[Mapping[UsageScopeKind, str]] = MappingProxyType({})

# Where a halting guard ran: before the tool (a pre-guard) or on its result.
GuardPosition = Literal["before_tool", "after_tool"]


@dataclass(frozen=True, slots=True)
class Decision:
    """One policy decision for a proposed tool invocation."""

    outcome: DecisionOutcome
    agent_name: str
    tool_name: str
    # Distinct roles the caller carried, in order; empty means the ``default``
    # policy decided the call.
    user_roles: tuple[str, ...] = ()
    # Role that granted or gated the call. ``None`` on a deny: no role granted
    # it, so naming one would misdirect whoever reads the record.
    deciding_role: str | None = None
    reason: str = ""
    error_type: str | None = None
    hint: dict[str, Any] | None = None
    violations: tuple[str, ...] = ()
    arguments: dict[str, Any] | None = None
    # The ABAC attribute snapshot the decision was evaluated against, so an
    # in-process observer sees the ``ctx.*`` values that drove the outcome, and
    # so the audit record can explain a ``ctx.*``-driven deny. Persisted by the
    # audit sender (redacted + capped in ``audit.AuditEvent.span_attributes``);
    # deliberately still absent from ``as_error_payload`` — the model must
    # never see it.
    attributes: dict[str, Any] | None = None
    # The run this decision belongs to. Persisted untouched (bounded ints and a
    # UUID, not caller data); absent from ``as_error_payload`` like
    # ``attributes`` — the model must not learn how close it is to its budget.
    run: RunAttribution = DETACHED_RUN
    # How each usage namespace was built (UsageState value), by scope kind; a kind
    # is absent when the policy references none of its paths. Audit- and app-only,
    # absent from as_error_payload like run.
    usage_states: Mapping[UsageScopeKind, str] = _NO_USAGE_STATES
    # The usage scope kinds whose roots (agent_usage, user_usage) the failing
    # constraints reference; empty unless a usage constraint failed. For the app, to
    # tell a user over quota from an agent over quota; never for the model.
    quota_scopes: frozenset[UsageScopeKind] = frozenset()
    # The guard that halted the call (its label) and where it ran, on a DENY or
    # NEEDS_APPROVAL a guard raised; ``None`` on a decision no guard made. Audit-
    # only, absent from as_error_payload: the model already sees the guard's
    # reason. The guard's free-text ``detail`` is never recorded here.
    halted_by: str | None = None
    guard_position: GuardPosition | None = None

    @classmethod
    def from_verdict(
        cls,
        verdict: Verdict,
        *,
        agent_name: str,
        tool_name: str,
        user_roles: tuple[str, ...] = (),
        deciding_role: str | None = None,
        arguments: dict[str, Any] | None = None,
        attributes: dict[str, Any] | None = None,
        run: RunAttribution = DETACHED_RUN,
        usage_states: Mapping[UsageScopeKind, str] = _NO_USAGE_STATES,
        quota_scopes: frozenset[UsageScopeKind] = frozenset(),
    ) -> "Decision":
        """Lift an engine :class:`Verdict` into a host-facing decision, stamping
        on the context the engine doesn't know."""
        return cls(
            outcome=verdict.outcome,
            agent_name=agent_name,
            tool_name=tool_name,
            user_roles=user_roles,
            deciding_role=deciding_role,
            reason=verdict.reason,
            error_type=_ERROR_TYPE_BY_OUTCOME.get(verdict.outcome),
            hint=verdict.hint,
            violations=verdict.violations,
            arguments=arguments,
            attributes=attributes,
            run=run,
            usage_states=usage_states,
            quota_scopes=quota_scopes,
        )

    @property
    def allowed(self) -> bool:
        return self.outcome is DecisionOutcome.ALLOW

    @property
    def usage_state(self) -> str | None:
        """The agent scope's state: what ``sec_ai.usage_state`` carries."""
        return self.usage_states.get(UsageScopeKind.AGENT)

    def as_error_payload(self) -> dict[str, Any]:
        """Default LLM-facing dict rendering. Adapters can build their own.

        ``role`` is the deciding role, so it is absent on a deny. The caller's
        other roles are withheld, like ``attributes``.
        """
        payload: dict[str, Any] = {
            "type": self.error_type or self.outcome.value,
            "message": self.reason,
            "tool_name": self.tool_name,
            "agent_name": self.agent_name,
            "retryable": False,
        }
        if self.deciding_role is not None:
            payload["role"] = self.deciding_role
        if self.hint is not None:
            payload["hint"] = self.hint
        if self.violations:
            payload["violations"] = list(self.violations)
        return payload

    def as_error_message(self) -> str:
        """Default LLM-facing string rendering for adapters that return a
        tool-result string (OpenAI Agents, Google ADK) or raise a
        text-bearing exception (pydantic_ai's `ModelRetry`).

        Includes ``reason`` when present, so a guard ``Halt``'s actionable
        message (e.g. "remove the credential") reaches the model on the
        string-rendering adapters, the way it does in ``as_error_payload``.
        """
        marker = self.error_type or self.outcome.value
        if self.outcome is DecisionOutcome.NEEDS_APPROVAL:
            body = f"Tool '{self.tool_name}' requires human approval before execution"
        else:
            body = f"Tool '{self.tool_name}' is denied by the agent policy"
        if self.reason:
            # Introduce the reason with a colon (so a lowercase, imperative
            # guard reason reads naturally) and give it terminal punctuation,
            # so it does not run straight into the closing sentence.
            reason = self.reason.rstrip()
            end = "" if reason.endswith((".", "!", "?")) else "."
            return f"[{marker}] {body}: {reason}{end} The tool was not executed."
        return f"[{marker}] {body}. The tool was not executed."
