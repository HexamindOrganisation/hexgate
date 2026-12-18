"""pydantic_ai adapter: resolve the platform policy, construct one
:class:`PolicyEnforcer`, and return a :class:`HexgatePydanticAgent`
proxy backed by a clone of the caller's ``Agent`` whose every run is
policy-gated (:class:`~hexgate.adapters.pydantic_ai.gate.GatedAgent`).

Policy is resolved from the platform at wrap time (fail-loud on a 404 —
register the agent first with ``hexgate register``) and refreshed by the
proxy at the top of every run.
"""

from __future__ import annotations

import copy
from collections.abc import Sequence
from typing import TYPE_CHECKING

from pydantic_ai import Agent

from hexgate.adapters.pydantic_ai.agent import HexgatePydanticAgent
from hexgate.adapters.pydantic_ai.gate import GatedAgent, PolicyGateCapability
from hexgate.approvals import ApprovalHandler
from hexgate.cloud.client import HexgateClient, HexgateConfig
from hexgate.config.env import resolve_api_key
from hexgate.guards.attach import resolve_guards
from hexgate.guards.stance import validate_guard_policy
from hexgate.guards.types import build_pipeline
from hexgate.security.agent_gate import (
    warn_if_admission_unenforced,
    warn_if_reach_unenforced,
)
from hexgate.security.bans import resolve_ban_gate
from hexgate.security.binding import PolicyBinding, resolve_policy
from hexgate.security.enforcer import build_enforcer
from hexgate.security.naming import canonical_agent_name

if TYPE_CHECKING:
    from hexgate.guards.types import Guard, GuardObserver


def _clone_agent(agent: Agent) -> Agent:
    """A shallow copy of ``agent`` with instrumentation on, the caller's own
    agent left as it was."""
    agent_copy = copy.copy(agent)
    agent_copy.instrument = True
    return agent_copy


def wrap_pydantic_agent(
    *,
    agent: Agent,
    api_key: str | None = None,
    approval_handler: ApprovalHandler | None = None,
    guards: Sequence[Guard] | None = None,
    guard_observer: GuardObserver | None = None,
) -> HexgatePydanticAgent:
    """Wrap a pydantic_ai agent with Hexgate policy + observability.

    Returns a :class:`HexgatePydanticAgent` backed by a clone of the
    caller's ``agent``; the original is not mutated. The proxy takes
    ``hexgate_context`` per call; role resolves at call time from the active
    :class:`HexgateContext`. ``NEEDS_APPROVAL`` fires ``approval_handler`` (async
    ``fn(decision) -> bool`` or ``bool`` shorthand); a truthy return
    runs the tool, falsy or missing handler raises :class:`ModelRetry`
    with an ``[approval_required]`` marker. ``api_key`` falls back to
    ``HEXGATE_API_KEY``. The enforced policy is the platform's;
    unlisted tools are denied.
    """
    resolved_key = resolve_api_key(api_key)
    if not resolved_key:
        raise ValueError(
            "No API key provided. Pass api_key= explicitly or set the HEXGATE_API_KEY environment variable."
        )

    agent_name = canonical_agent_name(agent)

    # One client shared by the policy and ban resolvers — avoids a second
    # biscuit verify + JWKS round-trip per wrapped agent.
    client = HexgateClient(HexgateConfig.from_env(api_key=resolved_key))
    resolved = resolve_policy(agent_name, api_key=resolved_key, client=client)
    enforcer = build_enforcer(
        resolved.engine, agent_name=agent_name, api_key=resolved_key, client=client
    )
    warn_if_admission_unenforced(
        resolved.engine, framework="pydantic_ai", agent_name=agent_name
    )
    warn_if_reach_unenforced(
        resolved.engine, framework="pydantic_ai", agent_name=agent_name
    )
    # Fall back to the guards stamped on the agent (attach_guards), so a stamped agent
    # served without an explicit guards= runs the guards its manifest declares.
    resolved_guards = resolve_guards(agent, guards)
    pipeline = build_pipeline(resolved_guards, observer=guard_observer)
    validate_guard_policy(resolved.engine, resolved_guards, agent_name=agent_name)
    # One gate on every tool call of every run, whichever toolset the tool
    # comes from (#466), rather than each tool of the function toolset only.
    gated_agent = GatedAgent(
        _clone_agent(agent),
        PolicyGateCapability(
            enforcer, approval_handler=approval_handler, pipeline=pipeline
        ),
    )

    return HexgatePydanticAgent(
        agent=gated_agent,
        api_key=resolved_key,
        agent_name=agent_name,
        binding=PolicyBinding(enforcer, resolved.source),
        ban_gate=resolve_ban_gate(agent_name, api_key=resolved_key, client=client),
    )
