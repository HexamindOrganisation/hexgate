"""Analyze a linked policy bundle for authoring problems — the lint layer.

The linker (:mod:`hexgate.security.linker`) *raises* :class:`LinkError` for the
unfixable cases (a capability that denies, a conflicting const, ``file_scope`` in
a module). This module runs over a **successfully linked** bundle and reports the
*soft* problems that don't stop composition but are almost always mistakes:

- **dead-grant** — a capability grants a tool a boundary ceiling excludes, so the
  grant never fires.
- **redundant-grant** — two capabilities grant the same tool identically.
- **unknown-tool** / **unknown-arg** — a rule references a tool or arg absent from
  the agent's manifest (drift between policy and code; per agent with
  :func:`analyze_project`'s ``manifests``), or an admission, reach or skill rule
  reads an arg its gate doesn't pass. Only checked when a manifest is supplied.
  Severity follows the failure direction: drift that
  leaves the real tool looser than intended (fail-open) is an error, see
  :func:`_modules_drift` and :func:`_resolved_drift`.
- **unknown-reach-target** — an ``agents:`` rule names an agent the project
  neither registers nor reaches as a sub-agent. Only checked when
  the project's manifests are supplied (:func:`analyze_project`'s ``manifests``).
- **unknown-agent** — a ``roles`` column names an agent the project doesn't
  register, so no agent runs under it: a misspelling leaves the agent it was
  meant for on the role's ``"*"`` cell, or nothing without one, and an
  unregistered sub-agent never fetches the project policy. Only checked when
  the project's manifests are supplied (:func:`analyze_project`'s ``manifests``).
- **permissive-default** — the ``default`` role grants something no named role
  grants (:func:`check_default_role_exposure`, over a resolved role map).
- **unknown-guard** / **ambiguous-guard** — a baseline ``guards:`` rule that names a
  guard the manifest doesn't declare, or names one declared more than once
  (:func:`lint_guards`). These run over a resolved ``PolicySet`` + manifest, not the
  module pipeline (guards live in a single-file policy; modules reject the block).
- **guard-divergence** — roles resolve to different guard settings, which the
  agent-level guard stance cannot represent.
- **unknown-skill** — a ``skills:`` rule names a skill the manifest doesn't
  declare. Only checked when a manifest is supplied and lists the skills.
- **unknown-ctx** — a constraint reads a ``ctx.<key>`` the agent's declared
  ``attributes_schema`` doesn't name. Only checked when the manifest declares
  one, and per agent, against that agent's own contract. A typo fails closed
  (warning), or open under an odd number of ``not`` (error); in a rule on a
  tool, skill or sub-agent the manifest doesn't list it is at most a warning,
  and none when another agent's manifest lists it (:meth:`_Contract.ceiling`).
- **unknown-root** — a constraint path that no call ever sets: its root isn't
  ``args`` / ``ctx`` / ``run`` / ``agent_usage`` / ``user_usage``, or it dots
  into the ``role`` / ``tool`` string. Manifest-free.
- **negated-usage-cap** — an ``agent_usage.*`` or ``user_usage.*`` path under
  an odd number of ``not`` (a boundary deny counts as one). Under ``usage.on_unavailable: deny``
  a missing value makes it true, so the cap passes. Manifest-free.

:func:`analyze_policy` is the one entry point over a resolved ``PolicySet``: every
check that applies to it, with the manifest-dependent ones gated on a manifest.

Every :class:`PolicyLint` carries the ``source`` file it attributes to — the same
contract the CLI (`hexgate policy check`) and the dashboard editor both consume.
Deferred (needs a solver): semantic conflicts — empty intersection, always-true /
always-false, subsumption.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Iterator, Mapping
from dataclasses import dataclass, replace
from difflib import get_close_matches
from typing import TYPE_CHECKING, Any, Literal

from hexgate.runtime.agent_usage import OnUnavailable
from hexgate.security.constraints import (
    FACTS,
    PATH_ROOTS,
    ConstraintParseError,
    iter_arg_refs_negated,
    parse_constraint,
)
from hexgate.security.linker import (
    link_policy_set,
    named_agent_roles,
    resolve_for_project,
    resolve_role_map,
)
from hexgate.security.models import (
    AGENT_RUN_TOOL,
    AgentPolicy,
    BaseToolPolicy,
    FileToolPolicy,
    ToolPolicy,
    agent_reach_target,
    gate_args,
    is_reserved_key,
    is_skill_key,
)
from hexgate.security.modules import (
    DEFAULT_AGENT,
    GRANT_MODES,
    AgentBinding,
    LayerKind,
    LinkError,
    LinkResult,
    ModuleContent,
    ProjectLinkResult,
    RoleMatrix,
)
from hexgate.security.naming import canonical_skill_name
from hexgate.security.network import EGRESS_TOOL_ARGS
from hexgate.security.policy_set import DEFAULT_ROLE_NAME, PolicySet, PolicySetError
from hexgate.security.usage_inputs import USAGE_SCOPE_KIND_BY_ROOT

if TYPE_CHECKING:  # avoid importing the manifest package eagerly
    from hexgate.manifest.models import AgentManifest

Severity = Literal["error", "warning", "info"]
LintCode = Literal[
    "ambiguous-guard",
    "constraint-erased",
    "dead-grant",
    "guard-divergence",
    "implicit-default",
    "link-error",
    "negated-usage-cap",
    "no-default-role",
    "permissive-default",
    "redundant-grant",
    "unknown-agent",
    "unknown-arg",
    "unknown-ctx",
    "unknown-guard",
    "unknown-reach-target",
    "unknown-root",
    "unknown-skill",
    "unknown-tool",
    "unused-capability",
]
SEVERITY_RANK: dict[Severity, int] = {"error": 0, "warning": 1, "info": 2}
# How an ``unknown-tool`` lint words a tool missing from one agent's manifest;
# see :class:`_Roster` for the every-agent wording.
_ABSENT_ONE = "which the agent's manifest doesn't declare"
# Why a name is no agent, for the lints checking names against the roster.
_NOT_AN_AGENT = "not registered, and not a sub-agent any manifest names"
# The roots a call's arguments and the caller's attributes are read under.
_ARGS_ROOT = "args"
_CTX_ROOT = "ctx"
# How many declared keys an ``unknown-ctx`` message names before "and N more".
_LISTED_ATTRIBUTES = 20
# The roots an ``unknown-root`` lint lists, e.g.
# "args., ctx., run., agent_usage. or user_usage.".
_ROOT_PREFIXES = (
    ", ".join(f"{root}." for root in PATH_ROOTS[:-1]) + f" or {PATH_ROOTS[-1]}."
)


@dataclass(frozen=True)
class PolicyLint:
    """One authoring problem, attributed to the file that caused it.

    ``line`` is ``None`` for now (file-level attribution); line-level lands with
    YAML position tracking in the loader. ``tier`` / ``tool`` are set when known;
    ``role`` / ``agent`` name the ``(role, agent)`` cell a project lint fired in.
    """

    code: LintCode
    severity: Severity
    message: str
    source: str | None = None
    line: int | None = None
    tier: LayerKind | None = None
    tool: str | None = None
    role: str | None = None
    agent: str | None = None


def check(
    boundaries: list[ModuleContent],
    capabilities: list[ModuleContent],
    *,
    manifest: AgentManifest | None = None,
) -> list[PolicyLint]:
    """Link + analyze in one call.

    A hard failure (the linker rejecting the bundle, or an invalid resolved
    policy) becomes a single ``error`` lint so a caller reports hard failures
    and soft lints through one uniform list. The except tuple matches what
    ``link_policy_set`` can raise: ``LinkError`` from the fold, and
    ``PolicySetError`` / ``ConstraintParseError`` from validating the resolved
    policy (e.g. an undefined ``consts`` reference).
    """
    try:
        result = link_policy_set(boundaries, capabilities)
    except _RESOLVE_ERRORS as exc:
        return [PolicyLint("link-error", "error", str(exc))]
    lints = analyze(result, boundaries, capabilities, manifest=manifest)
    lints += _module_unknown_roots(boundaries, capabilities)
    lints += _module_negated_usage_caps(boundaries, capabilities)
    return sorted(lints, key=lambda lint: SEVERITY_RANK[lint.severity])


def analyze(
    result: LinkResult,
    boundaries: list[ModuleContent],
    capabilities: list[ModuleContent],
    *,
    manifest: AgentManifest | None = None,
) -> list[PolicyLint]:
    """Soft lints over a successfully-linked bundle, most-severe first.

    Needs the input modules (not just ``result``) to know what each layer
    *declared* versus what survived the fold.
    """
    lints = _soft_lints(result, capabilities)
    if manifest is not None:
        code = _declared(manifest)
        lints += _modules_drift(boundaries, "boundary", code, absent=_ABSENT_ONE)
        lints += _modules_drift(capabilities, "capability", code, absent=_ABSENT_ONE)
        contract = _contract(manifest)
        if contract is not None:
            lints += _modules_unknown_ctx(boundaries, capabilities, contract)
    return sorted(lints, key=lambda lint: SEVERITY_RANK[lint.severity])


def _soft_lints(
    result: LinkResult, capabilities: list[ModuleContent]
) -> list[PolicyLint]:
    """The manifest-free lints over one linked role."""
    return (
        _dead_grants(result, capabilities)
        + _redundant_grants(capabilities)
        + _constraint_erased(capabilities)
    )


def check_project(
    boundaries: list[ModuleContent],
    library: list[ModuleContent],
    roles: RoleMatrix | None,
    *,
    manifest: AgentManifest | None = None,
    manifests: Mapping[str, AgentManifest] | None = None,
    registered_agents: Collection[str] = (),
) -> list[PolicyLint]:
    """Resolve a project and lint every role of every agent column. See
    :func:`analyze_project` for the inputs and :func:`check` for the single-role
    form. A ``"*"`` column that doesn't resolve folds into one ``error`` lint,
    same contract as ``check``."""
    try:
        result = resolve_for_project(boundaries, library, roles)
    except _RESOLVE_ERRORS as exc:
        return [PolicyLint("link-error", "error", str(exc))]
    return analyze_project(
        result,
        boundaries,
        library,
        roles,
        manifest=manifest,
        manifests=manifests,
        registered_agents=registered_agents,
    )


def analyze_project(
    result: ProjectLinkResult,
    boundaries: list[ModuleContent],
    library: list[ModuleContent],
    roles: RoleMatrix | None,
    *,
    manifest: AgentManifest | None = None,
    manifests: Mapping[str, AgentManifest] | None = None,
    registered_agents: Collection[str] = (),
) -> list[PolicyLint]:
    """Soft lints across every ``(role, agent)`` cell, most-severe first.

    ``result`` is the ``"*"`` column's resolution. A grant dead under one role's
    ceiling can be alive under another, so the per-capability lints run once per
    cell over the capabilities it imports, tagged with its role and, for a named
    agent's cell, its agent. A named column that doesn't resolve (an unknown
    capability in ``roles: {member: {billing_bot: [nope]}}``) is a ``link-error``.

    The manifest-dependent lints need either ``manifest`` (one agent's) or
    ``manifests`` (each registered agent's, by name), not both:

    - a named agent's cells are drift-checked against its own manifest;
    - the ``"*"`` cell, which any agent can fall through to, the boundaries,
      org-wide ceilings that may name any agent's tool, and the capabilities no
      cell imports are drift-checked against every agent's tools and skills:
      ``manifest`` alone stands for them, as on the CLI's ``--manifest``;
    - where those are unknown (a named agent with no manifest; with
      ``manifests``, any agent registered without one in ``registered_agents``,
      or a sub-agent with none), only the arguments an agent, skill or egress
      rule reads are checked, against what its gate or the egress proxy passes;
    - ``unknown-ctx`` checks each agent that declares an ``attributes_schema``
      against its own contract, over the cells it runs (its own, else ``"*"``)
      and the boundaries; a single ``manifest`` is checked as the agent it
      names;
    - with ``manifests``, ``unknown-reach-target`` flags an ``agents:`` rule whose
      target is no registered agent and no sub-agent a manifest reaches, and
      ``unknown-agent`` a ``roles`` column naming no registered agent.

    The registered agents are the roster: a ``roles`` column naming an agent
    outside it gets only the gate-argument checks, and widens nothing, so a
    misspelled column cannot silence the project's drift.

    An empty ``manifests`` is no manifest at all: with no agent's tools known,
    every rule would read as drift.

    Two project-level lints span roles: ``unused-capability`` (a library pack no
    cell imports) and ``no-default-role`` (roles defined but no ``default``, so
    unroled callers get fail-closed deny).
    """
    named = named_agent_roles(roles)
    roster = _roster(manifest, manifests, registered_agents)
    star_code = None if roster is None else roster.shared
    star_absent = _ABSENT_ONE if roster is None else roster.absent
    lints: list[PolicyLint] = []
    # The resolver's own expansion, so the analyzer lints exactly the cells that
    # compiled; ``result`` resolved without error, so this can't raise here.
    for role, caps in resolve_role_map(roles, library).items():
        lints += _cell_lints(
            result.by_role[role], caps, star_code, role, None, absent=star_absent
        )
    for agent, own_roles in sorted(named.items()):
        code = None if roster is None else roster.by_agent.get(agent, _UNKNOWN)
        lints += _named_column_lints(agent, own_roles, boundaries, library, roles, code)
        if roster is not None and roster.registered is not None:
            if agent not in roster.registered:
                lints += _unknown_agent(agent, own_roles, roles, roster)
    lints += _project_lints(boundaries, library, roles, roster)
    for contract in _contracts(manifest, manifests):
        lints += _agent_unknown_ctx(contract, boundaries, library, roles)
    return sorted(lints, key=lambda lint: SEVERITY_RANK[lint.severity])


# What resolving a project or linking a bundle can raise: ``LinkError`` from the
# fold, ``PolicySetError`` / ``ConstraintParseError`` from the resolved policy.
_RESOLVE_ERRORS = (LinkError, PolicySetError, ConstraintParseError)


@dataclass(frozen=True)
class _Declared:
    """What agents' code declares: accepted argument names by tool (the egress
    tools' included) and skill names, as the gates key them. ``None`` when some
    agent's are unknown: then only the arguments a gate or the egress proxy
    passes are checked, since a tool or skill missing from the rest may be that
    agent's."""

    tools: dict[str, set[str]] | None
    skills: set[str] | None


_UNKNOWN = _Declared(None, None)


def _declared(*manifests: AgentManifest) -> _Declared:
    """What ``manifests`` declare, merged."""
    return _Declared(_tool_props(*manifests), _manifest_skills(*manifests))


@dataclass(frozen=True)
class _Roster:
    """What the project's agents declare, for the manifest-dependent lints.

    ``by_agent`` holds what each agent whose manifest is known declares.
    ``shared`` is every agent's, or :data:`_UNKNOWN` when some agent's is
    unknown; built from one ``manifest``, it is that manifest's, standing for
    every agent. ``registered`` is the agents the platform knows, the only ones
    that can fetch the project policy, so what a ``roles`` column may name;
    ``reach_targets`` adds the sub-agents a manifest names, so what an
    ``agents:`` rule may name, since the parent enforces those. Both are ``None`` when the roster comes from a single
    ``manifest``, which says nothing about the other agents.
    """

    by_agent: dict[str, _Declared]
    shared: _Declared
    registered: frozenset[str] | None
    reach_targets: frozenset[str] | None

    @property
    def absent(self) -> str:
        """How a tool or skill missing from ``shared`` is worded."""
        if self.reach_targets is None:  # one agent's manifest stands for all
            return _ABSENT_ONE
        return "which no agent's manifest declares"


def _roster(
    manifest: AgentManifest | None,
    manifests: Mapping[str, AgentManifest] | None,
    registered_agents: Collection[str],
) -> _Roster | None:
    """The roster the inputs describe; ``None`` with no manifest at all."""
    if manifest is not None and manifests:
        raise TypeError("pass manifest or manifests, not both")
    if not manifests:
        if manifest is None:
            return None
        code = _declared(manifest)
        return _Roster({manifest.name: code}, code, None, None)
    subagents = {ref.name for m in manifests.values() for ref in m.subagents or ()}
    registered = frozenset({*manifests, *registered_agents})
    agents = registered | subagents
    return _Roster(
        {name: _declared(m) for name, m in manifests.items()},
        _declared(*manifests.values()) if agents <= manifests.keys() else _UNKNOWN,
        registered,
        agents,
    )


def _named_column_lints(
    agent: str,
    own_roles: set[str],
    boundaries: list[ModuleContent],
    library: list[ModuleContent],
    roles: RoleMatrix | None,
    code: _Declared | None,
) -> list[PolicyLint]:
    """Lints for the cells ``agent`` defines. Its other roles fall back to the
    ``"*"`` cell, which is linted already. A cell that doesn't resolve (an
    unknown capability in ``roles: {member: {billing_bot: [nope]}}``) is a
    ``link-error``."""
    try:
        cells = resolve_role_map(roles, library, agent)
    except LinkError as exc:
        return [PolicyLint("link-error", "error", str(exc), agent=agent)]
    lints: list[PolicyLint] = []
    for role in sorted(own_roles):
        try:
            linked = link_policy_set(boundaries, cells[role])
        except _RESOLVE_ERRORS as exc:
            lints.append(
                PolicyLint("link-error", "error", str(exc), role=role, agent=agent)
            )
            continue
        lints += _cell_lints(linked, cells[role], code, role, agent, absent=_ABSENT_ONE)
    return lints


def _cell_lints(
    linked: LinkResult,
    caps: list[ModuleContent],
    code: _Declared | None,
    role: str,
    agent: str | None,
    *,
    absent: str,
) -> list[PolicyLint]:
    """Soft lints, and with ``code`` capability drift, for one ``(role, agent)``
    cell, tagged with it (``agent`` is ``None`` for ``"*"``)."""
    lints = _soft_lints(linked, caps)
    if code is not None:
        lints += _modules_drift(caps, "capability", code, absent=absent)
    return [replace(lint, role=role, agent=agent) for lint in lints]


def _project_lints(
    boundaries: list[ModuleContent],
    library: list[ModuleContent],
    roles: RoleMatrix | None,
    roster: _Roster | None,
) -> list[PolicyLint]:
    """The lints that span cells: role and agent stay ``None``, so a role-scoped
    ``check --role X`` view still surfaces them."""
    imported = _all_imported_names(roles, library)
    unused = [cap for cap in library if cap.name not in imported]
    lints = _unused_capabilities(unused)
    # Once per module, not per cell: a module's paths don't depend on the cell.
    lints += _module_unknown_roots(boundaries, library)
    lints += _module_negated_usage_caps(boundaries, library)
    if roles and DEFAULT_ROLE_NAME not in roles:
        lints.append(
            PolicyLint(
                code="no-default-role",
                severity="info",
                message=(
                    f"no {DEFAULT_ROLE_NAME!r} role defined; a caller with no role "
                    "resolves to fail-closed deny"
                ),
            )
        )
    if roster is not None:
        shared, absent = roster.shared, roster.absent
        lints += _modules_drift(boundaries, "boundary", shared, absent=absent)
        lints += _modules_drift(unused, "capability", shared, absent=absent)
        if roster.reach_targets is not None:
            modules = [*boundaries, *library]
            lints += _unknown_reach_targets(modules, roster.reach_targets)
    return lints


def _all_imported_names(
    roles: RoleMatrix | None, library: list[ModuleContent]
) -> set[str]:
    """Capability names imported by ANY ``(role, agent)`` cell.

    Spans the whole matrix (every agent column, not just ``"*"``) so a capability
    used only by a named agent isn't falsely flagged unused. ``roles is None`` is
    the all-compose case: every library capability counts as imported.
    """
    if roles is None:
        return {cap.name for cap in library}
    names: set[str] = set()
    for cells in roles.values():
        if isinstance(cells, Mapping):  # the (role, agent) matrix
            for binding in cells.values():
                names.update(binding.capabilities)
        else:  # legacy flat `role: [names]`
            names.update(cells)
    return names


def _unused_capabilities(unused: list[ModuleContent]) -> list[PolicyLint]:
    """A library capability that no role/agent imports. Authoring dead-weight."""
    return [
        PolicyLint(
            code="unused-capability",
            severity="info",
            message=f"capability {cap.name!r} is imported by no role",
            source=cap.source,
            tier="capability",
            tool=None,
        )
        for cap in unused
    ]


def _dead_grants(
    result: LinkResult, capabilities: list[ModuleContent]
) -> list[PolicyLint]:
    """A capability grant that the effective policy doesn't allow never fires.

    Keyed off the *resolved* policy, not just ``trace.shadowed``, so it catches
    every dead grant: a ceiling that excludes the tool AND a boundary that
    hard-denies it (the latter never enters ``shadowed`` — it takes the
    absolute-deny path in the fold). A grant survives iff the effective tool is
    still allow/approval.
    """
    effective = result.effective[DEFAULT_ROLE_NAME]
    out: list[PolicyLint] = []
    for cap in capabilities:
        # effective_tools: composed agent-level grants (admission/reach lowered to
        # agent.* keys) are linted like ordinary tools. A shadowed agent key stays
        # in the resolved policy as an explicit deny (not GRANT_MODES), so it is
        # correctly reported dead here.
        for tool, tp in cap.policy.effective_tools.items():
            if tp.mode not in GRANT_MODES:
                continue
            eff = effective.tools.get(tool)
            if eff is not None and eff.mode in GRANT_MODES:
                continue  # the grant contributes to the effective allow — alive
            out.append(
                PolicyLint(
                    code="dead-grant",
                    severity="warning",
                    message=(
                        f"{cap.name!r} grants {tool!r} but {_dead_reason(tool, result)}"
                        f" — this grant never fires"
                    ),
                    source=cap.source,
                    tier="capability",
                    tool=tool,
                )
            )
    return out


def _dead_reason(tool: str, result: LinkResult) -> str:
    """Why a grant is dead: a ceiling that excludes it, or a boundary deny."""
    shadowed_by = result.trace.shadowed.get(tool)
    if shadowed_by is not None:
        return f"boundary {shadowed_by.module!r} (a ceiling) never permits it"
    return "a boundary denies it"


def _redundant_grants(capabilities: list[ModuleContent]) -> list[PolicyLint]:
    """Two capabilities granting the same tool with the same mode + constraints."""
    out: list[PolicyLint] = []
    seen: dict[tuple[str, str, tuple[str, ...]], ModuleContent] = {}
    for cap in capabilities:
        for tool, tp in cap.policy.effective_tools.items():
            if tp.mode not in GRANT_MODES:
                continue
            key = (tool, tp.mode, tuple(sorted(tp.constraints)))
            first = seen.get(key)
            if first is not None:
                out.append(
                    PolicyLint(
                        code="redundant-grant",
                        severity="info",
                        message=(
                            f"{cap.name!r} repeats the {tool!r} grant already in "
                            f"{first.name!r}"
                        ),
                        source=cap.source,
                        tier="capability",
                        tool=tool,
                    )
                )
            else:
                seen[key] = cap
    return out


def _constraint_erased(capabilities: list[ModuleContent]) -> list[PolicyLint]:
    """A constrained grant nullified by an unconditional sibling grant.

    Capability grants for one tool union, so an unconditional grant (no
    constraints) widens the tool to everything and drops every sibling's
    condition. That is intended union semantics, but it is the security-relevant
    direction (a tight rule silently erased), so it warrants a warning.
    """
    grants: dict[str, list[tuple[ModuleContent, Any]]] = {}
    for cap in capabilities:
        for tool, tp in cap.policy.effective_tools.items():
            if tp.mode in GRANT_MODES:
                grants.setdefault(tool, []).append((cap, tp))

    out: list[PolicyLint] = []
    for tool, entries in grants.items():
        unconditional = [cap for cap, tp in entries if not tp.constraints]
        if not unconditional:
            continue
        for cap, tp in entries:
            if tp.constraints:
                out.append(
                    PolicyLint(
                        code="constraint-erased",
                        severity="warning",
                        message=(
                            f"{cap.name!r} constrains {tool!r}, but "
                            f"{unconditional[0].name!r} grants it unconditionally, "
                            f"so the constraint is dropped from the effective policy"
                        ),
                        source=cap.source,
                        tier="capability",
                        tool=tool,
                    )
                )
    return out


def _modules_drift(
    modules: list[ModuleContent],
    tier: LayerKind,
    declared: _Declared,
    *,
    absent: str,
) -> list[PolicyLint]:
    """Rules in ``modules`` referencing tools / args / skills the code
    ``declared`` doesn't have; ``absent`` words a missing tool or skill.

    Severity follows the failure direction, not just the tier:
      * boundary allow/approval (a ceiling) naming a missing tool leaves the real
        tool uncapped -> fail-open -> error.
      * boundary deny naming a missing tool protects nothing and breaks nothing
        -> info.
      * capability drift is a dead grant -> warning.
      * an arg typo compares False, so it fails closed (warning) unless it ends
        up under an odd number of ``not`` -- counting the ``not (...)`` the linker
        wraps a boundary deny in -- where it fails open (error).

    Policy-level ``constraints`` are not walked: they have no tool to check
    ``args.*`` against, and ``link()`` rejects the field in a module anyway, so
    this pipeline never sees one.
    """
    out: list[PolicyLint] = []
    for module in modules:
        rules = module.policy.effective_tools
        owner, source = repr(module.name), module.source
        out += _tool_drift(
            rules, declared.tools, owner=owner, source=source, tier=tier, absent=absent
        )
        out += _skill_drift(
            rules, declared.skills, owner=owner, source=source, tier=tier, absent=absent
        )
    return out


def _tiered(
    boundaries: list[ModuleContent], capabilities: list[ModuleContent]
) -> Iterator[tuple[ModuleContent, LayerKind]]:
    """Each module with its tier, boundaries first."""
    yield from ((module, "boundary") for module in boundaries)
    yield from ((module, "capability") for module in capabilities)


def _runs_negated(tier: LayerKind | None, mode: str) -> bool:
    """Whether a module rule's constraints run under ``not``: the linker folds
    a boundary deny's region into ``not (...)``."""
    return tier == "boundary" and mode == "deny"


def _unknown_reach_targets(
    modules: list[ModuleContent], targets: frozenset[str]
) -> list[PolicyLint]:
    """An ``agents:`` rule whose target is in none of ``targets``: the agents
    registered or named as a sub-agent.

    Graded by what the real target falls back to (:func:`_unknown_target_severity`).
    One lint per rule, at its worst severity over the ``via`` modes it lowers to.
    """
    out: list[PolicyLint] = []
    for module in modules:
        worst: dict[str, Severity] = {}
        for key, tp in module.policy.effective_tools.items():
            target = agent_reach_target(key)
            if target is not None and target not in targets:
                _keep_worst(worst, target, _unknown_target_severity(module, tp))
        out += [
            PolicyLint(
                code="unknown-reach-target",
                severity=severity,
                message=(
                    f"{module.name!r} governs reaching agent {target!r}, which no "
                    f"agent is: {_NOT_AN_AGENT}"
                ),
                source=module.source,
                tier=module.kind,
            )
            for target, severity in sorted(worst.items())
        ]
    return out


def _unknown_agent(
    agent: str, own_roles: set[str], roles: RoleMatrix, roster: _Roster
) -> list[PolicyLint]:
    """``agent``'s ``roles`` column, where ``agent`` is not registered, so no
    agent runs under it.

    An unregistered sub-agent never fetches the project policy and keeps its
    local one, so the column doesn't apply (warning). Any other name is no agent
    (a misspelling, most likely), so the agent it was meant for gets the role's
    ``"*"`` cell instead. Where that cell imports a capability the column leaves
    out and some registered agent has no cell of its own there, the column was a
    restriction the real agent escapes (error); otherwise it only fails to grant
    (warning)."""
    if agent in (roster.reach_targets or ()):
        message = (
            "this roles column names a sub-agent that isn't registered, so it "
            "never fetches the project policy and keeps its local one: the "
            "column doesn't apply"
        )
        return [
            PolicyLint(
                code="unknown-agent",
                severity="warning",
                message=message,
                role=role,
                agent=agent,
            )
            for role in sorted(own_roles)
        ]
    registered = roster.registered or frozenset()
    return [
        PolicyLint(
            code="unknown-agent",
            severity="error"
            if _star_widens(roles[role], agent, registered)
            else "warning",
            message=(
                f"this roles column names no agent: {_NOT_AN_AGENT}, so the agent "
                "it was meant for doesn't get it"
            ),
            role=role,
            agent=agent,
        )
        for role in sorted(own_roles)
    ]


def _star_widens(
    cells: Mapping[str, AgentBinding], agent: str, targets: frozenset[str]
) -> bool:
    """Whether some agent in ``targets`` falls back to a ``"*"`` cell that imports
    a capability ``agent``'s cell leaves out."""
    star = cells.get(DEFAULT_AGENT)
    if star is None or targets <= cells.keys():
        return False
    return bool(set(star.capabilities) - set(cells[agent].capabilities))


def _unknown_target_severity(module: ModuleContent, rule: BaseToolPolicy) -> Severity:
    """A misspelled reach target, graded by what the real one falls back to.

    Reach is closed-world, so a capability's misspelled target is a grant that
    never fires (warning). A boundary rule on one leaves the real target to the
    boundary's default: under ``deny`` the real target is excluded anyway, so a
    misspelled grant never fires (warning) and a misspelled deny is redundant
    (info). Under a non-deny default the real target is neither capped nor
    denied, so a rule that restricts (a deny, an approval, or constraints)
    leaves it looser than the boundary says (error); a plain ``allow`` restricts
    nothing, so its typo changes nothing (info)."""
    if module.kind == "capability":
        return "warning"
    if module.policy.default_policy.mode == "deny":
        return "info" if rule.mode == "deny" else "warning"
    return "error" if rule.mode != "allow" or rule.constraints else "info"


def _unknown_tool_severity(tier: LayerKind, mode: str) -> Severity:
    """A boundary deny on a missing tool is harmless; a boundary ceiling that
    names a missing tool leaves the real tool uncapped (fail-open)."""
    if tier == "capability":
        return "warning"
    return "info" if mode == "deny" else "error"


def lint_guards(
    policy_set: PolicySet,
    manifest: AgentManifest,
    *,
    source: str | None = None,
) -> list[PolicyLint]:
    """Authoring lints for the ``guards:`` block against the agent's manifest.

    The ergonomic ahead of the runtime "stop cold" (R-GUARD-006 / R-GUARD-007):
    surface, at ``hexgate policy validate`` time, the guard mistakes that otherwise
    only bite at construction or run silently. Severity mirrors the runtime
    consequence, as ``_modules_drift`` does — a guaranteed hard-stop is an ``error``, a silent
    no-op is a ``warning``:

    - ``unknown-guard`` (**error**) — a baseline ``guards:`` rule names a guard the
      manifest does not declare (a typo, or a guard deleted from the code). The runtime
      stops cold on this, so the policy is guaranteed to crash the agent; failing
      validate is faithful.
    - ``ambiguous-guard`` (**error**) — a governed name is declared by more than one
      guard (two functions share a ``__name__``), so a policy cannot address them
      separately. The runtime also stops cold (``GuardClosedWorldError`` "attached
      more than once").

    v1 governs guards only at the baseline (R-GUARD-006), so there is no per-tool
    reach lint. Runs on the resolved ``policy_set`` (guards live in a single-file
    policy; modules reject the block), across every role, deduped. Guard names are
    matched by ``GuardManifest.name`` (the guard's function label), the same key the
    runtime and the policy use.
    """
    by_name: dict[str, list] = {}
    for gm in manifest.guards or []:
        by_name.setdefault(gm.name, []).append(gm)

    # Every baseline guard reference across roles, deduped. Iterating roles (not
    # guard_stance) keeps this robust to a role-divergent policy, which is a separate
    # build-time error.
    baseline: set[str] = set()
    for role in policy_set.roles:
        baseline.update(policy_set.policy_for(role).guards)

    out: list[PolicyLint] = []
    for name in sorted(baseline):
        entries = by_name.get(name, ())
        if not entries:
            out.append(
                PolicyLint(
                    code="unknown-guard",
                    severity="error",
                    message=(
                        f"policy governs guard {name!r}, which the agent's manifest "
                        "doesn't declare (a typo, or a guard removed from the code); "
                        "the agent would stop cold at construction"
                    ),
                    source=source,
                )
            )
        elif len(entries) > 1:
            out.append(
                PolicyLint(
                    code="ambiguous-guard",
                    severity="error",
                    message=(
                        f"policy governs guard {name!r}, which is attached more than "
                        "once, so a policy cannot address them separately; the agent "
                        "would stop cold at construction — give each a distinct name"
                    ),
                    source=source,
                )
            )
    return out


def _tool_props(*manifests: AgentManifest) -> dict[str, set[str]]:
    """Accepted argument names by tool, across ``manifests``: each manifest
    tool's, plus the egress tools', which are enforced like tools but never
    appear in a manifest."""
    props = {name: set(args) for name, args in EGRESS_TOOL_ARGS.items()}
    for manifest in manifests:
        for tool in manifest.tools:
            props.setdefault(tool.name, set()).update(tool.input_schema.properties)
    return props


def _tool_drift(
    tools: dict[str, ToolPolicy],
    tool_props: dict[str, set[str]] | None,
    *,
    owner: str,
    source: str | None,
    tier: LayerKind | None,
    default: BaseToolPolicy | None = None,
    role: str | None = None,
    absent: str = _ABSENT_ONE,
) -> list[PolicyLint]:
    """``unknown-tool`` / ``unknown-arg`` for one rule set: a module's (``tier``
    set) or a resolved role's (``default``, its fallback policy, set). ``owner``
    names what holds the rules in the messages and ``absent`` how a missing tool
    is worded. A lowered agent or skill key is never an unknown tool
    (:func:`_skill_drift` checks the skill name); its args are checked against
    what its gate passes, and an egress tool's against what the proxy passes.
    With ``tool_props`` ``None`` only those are checked."""
    out: list[PolicyLint] = []
    for tool, tp in tools.items():
        if is_reserved_key(tool):
            valid_args = gate_args(tool)
        elif tool in EGRESS_TOOL_ARGS:  # the proxy's args, whatever the manifest
            valid_args = EGRESS_TOOL_ARGS[tool]
        elif tool_props is None:
            continue
        elif tool in tool_props:
            valid_args = tool_props[tool]
        else:
            severity = (
                _resolved_unknown_tool_severity(tp, default)
                if default is not None
                else _unknown_tool_severity(tier, tp.mode)
            )
            out.append(
                PolicyLint(
                    code="unknown-tool",
                    severity=severity,
                    message=f"{owner} references tool {tool!r}, {absent}",
                    source=source,
                    tier=tier,
                    tool=tool,
                    role=role,
                )
            )
            continue
        if default is not None and tp.mode == "deny":
            continue  # a resolved deny is unconditional: its constraints never run
        negated = _runs_negated(tier, tp.mode)
        unknown = _unknown_args(tp.constraints, valid_args, negated)
        for arg, severity in unknown.items():
            out.append(
                PolicyLint(
                    code="unknown-arg",
                    severity=severity,
                    message=(
                        f"{owner} constrains {tool!r} on args.{arg}, "
                        "which the tool doesn't accept"
                    ),
                    source=source,
                    tier=tier,
                    tool=tool,
                    role=role,
                )
            )
    return out


def _manifest_skills(*manifests: AgentManifest) -> set[str] | None:
    """The skills ``manifests`` declare, named as the skill gate's keys name them,
    or ``None`` when one doesn't list them all: the builders record ``None`` both
    for no skills and for a listing that failed, and cut a list at
    ``MAX_SKILLS``, while the skill gate still runs for every skill."""
    from hexgate.manifest.models import MAX_SKILLS

    if any(m.skills is None or len(m.skills) >= MAX_SKILLS for m in manifests):
        return None
    return {canonical_skill_name(s.name) for m in manifests for s in m.skills}


def _skill_drift(
    tools: Mapping[str, ToolPolicy],
    skills: set[str] | None,
    *,
    owner: str,
    source: str | None,
    tier: LayerKind | None,
    role: str | None = None,
    absent: str = _ABSENT_ONE,
) -> list[PolicyLint]:
    """``unknown-skill`` for each skill the lowered ``skill*:`` keys in ``tools``
    name that ``skills`` lacks, once per skill over its levels; none when
    ``skills`` is ``None`` (unknown).

    In a resolved role (``tier`` unset) the real skill, unlisted, is denied
    closed-world either way: a grant never fires (warning), a deny protects
    nothing (info). A module's is graded like an unknown tool's
    (:func:`_unknown_tool_severity`): a boundary grant's fence never reaches the
    real skill, which runs on a capability's grant alone (error)."""
    if skills is None:
        return []
    worst: dict[str, Severity] = {}
    for key, tp in tools.items():
        if not is_skill_key(key):
            continue
        name = key.partition(":")[2]
        if name not in skills:
            _keep_worst(worst, name, _unknown_skill_severity(tier, tp.mode))
    return [
        PolicyLint(
            code="unknown-skill",
            severity=severity,
            message=f"{owner} governs skill {name!r}, {absent}",
            source=source,
            tier=tier,
            role=role,
        )
        for name, severity in sorted(worst.items())
    ]


def _unknown_skill_severity(tier: LayerKind | None, mode: str) -> Severity:
    """See :func:`_skill_drift`."""
    if tier is not None:
        return _unknown_tool_severity(tier, mode)
    return "info" if mode == "deny" else "warning"


# How far each mode restricts a call, loosest first.
MODE_STRICTNESS = {"allow": 0, "approval_required": 1, "deny": 2}


def _resolved_unknown_tool_severity(
    rule: ToolPolicy, default: BaseToolPolicy
) -> Severity:
    """The real tool falls through to ``default``. If that lets through any call
    the misspelled rule would have denied or sent to approval -- a tighter mode,
    or a restricted grant over a non-deny default -- the real tool runs looser
    than intended: fail-open, error. Otherwise a deny protects nothing (info) and
    a grant never fires (warning)."""
    if MODE_STRICTNESS[rule.mode] > MODE_STRICTNESS[default.mode] or (
        rule.mode != "deny" and default.mode != "deny" and _restricts_calls(rule)
    ):
        return "error"
    return "info" if rule.mode == "deny" else "warning"


def _restricts_calls(rule: ToolPolicy) -> bool:
    """Whether a grant denies some calls: :func:`evaluate_tool_call` checks its
    ``constraints`` and, on a file tool, its ``file_scope``."""
    return bool(rule.constraints) or (
        isinstance(rule, FileToolPolicy) and rule.file_scope is not None
    )


def _unknown_args(
    constraints: list[str], valid_args: Collection[str], negated: bool
) -> dict[str, Severity]:
    """Each ``args.<x>`` the constraints use that isn't in ``valid_args``, with
    its worst severity over every use (see :func:`_missing_refs`)."""
    return _unlisted_keys(_ARGS_ROOT, constraints, valid_args, negated)


def _unlisted_keys(
    root: str, constraints: list[str], listed: Collection[str], negated: bool
) -> dict[str, Severity]:
    """Each ``<root>.<key>`` the constraints use whose key isn't in ``listed``,
    with its worst severity over every use (see :func:`_missing_refs`)."""

    def unknown(path: tuple[str, ...]) -> str | None:
        if len(path) < 2 or path[0] != root or path[1] in listed:
            return None
        return path[1]

    return _missing_refs(constraints, negated, unknown)


def _missing_refs(
    constraints: list[str],
    negated: bool,
    missing: Callable[[tuple[str, ...]], str | None],
) -> dict[str, Severity]:
    """Each field path the constraints use that is never set at runtime, keyed by
    what ``missing`` names it (``None``: the path is fine), with its worst
    severity over every use.

    A comparison on a missing field is False. Under an even number of ``not``
    (counting ``negated``, the rule's own) that fails closed (warning); under an
    odd number it is always True, which fails open (error)."""
    out: dict[str, Severity] = {}
    for raw in constraints:
        for path, odd in iter_arg_refs_negated(parse_constraint(raw), negated):
            name = missing(path)
            if name is not None:
                _keep_worst(out, name, "error" if odd else "warning")
    return out


def _keep_worst(worst: dict[Any, Severity], key: Any, severity: Severity) -> None:
    """Record ``severity`` under ``key`` unless a more severe one is there."""
    current = worst.get(key)
    if current is None or SEVERITY_RANK[severity] < SEVERITY_RANK[current]:
        worst[key] = severity


# ---------------------------------------------------------------------------
# Cross-role exposure. Not part of ``analyze()``: that pipeline is module-scoped
# and single-role (``LinkResult.effective`` holds only ``default``), so it has
# nothing to say about a role map. Takes a resolved PolicySet instead.
# ---------------------------------------------------------------------------


def _exposed_grant_message(tool: str, mode: str, alias: str | None) -> str:
    """Wording for one grant reachable through the fallback role.

    Names the aliased role when the fallback is inferred: saying "no named role
    grants it" would be false there, since the alias *is* a named role.
    """
    if alias is not None:
        return (
            f"{alias!r} is the inferred fallback and grants {tool!r} ({mode}), so "
            "any caller reaches it by carrying a role this policy doesn't "
            f"define. Add an explicit least-privilege {DEFAULT_ROLE_NAME!r} role, "
            f"or move the grant into a mixin the roles that need it inherit."
        )
    return (
        f"the {DEFAULT_ROLE_NAME!r} role grants {tool!r} ({mode}) and no named "
        f"role does. {DEFAULT_ROLE_NAME!r} is the fallback for every unrecognised "
        "role name, so any caller can reach this tool by carrying a role this "
        "policy doesn't define. Move the grant to the roles that need it, or "
        f"into a mixin they inherit, and keep {DEFAULT_ROLE_NAME!r} "
        "least-privilege."
    )


def check_default_role_exposure(
    policy_set: PolicySet, *, source: str | None = None
) -> list[PolicyLint]:
    """Warn when the ``default`` role grants something no named role grants.

    Any unrecognised role name resolves to ``default`` and joins the caller's
    union, so a tool reachable only through ``default`` is reachable by anyone.

    A document that declares roles but no ``default`` also gets
    ``implicit-default``, and its per-grant messages name the aliased role rather
    than claiming no named role grants them.

    Silent for a single-role policy set: a legacy flat ``policy.yaml`` *is* the
    ``default`` role. ``warning`` rather than ``error`` for the same reason —
    CI opts in via ``--max-severity warning``.
    """
    named = [role for role in policy_set.roles if role != DEFAULT_ROLE_NAME]
    if not named:
        return []

    default_policy = policy_set.policy_for(DEFAULT_ROLE_NAME)
    # Drop the role ``default`` aliases — inferred by the loader, or named by an
    # explicit ``default=``. It resolves to the *same policy object*, so leaving
    # it in answers "does a named role grant this too?" with yes for every one of
    # its own grants, silencing the check on the shape that most needs it.
    others = [
        policy
        for policy in (policy_set.policy_for(role) for role in named)
        if policy is not default_policy
    ]
    alias = policy_set.aliased_default
    lints: list[PolicyLint] = []

    if alias is not None:
        lints.append(
            PolicyLint(
                code="implicit-default",
                severity="warning",
                message=(
                    f"no role is named {DEFAULT_ROLE_NAME!r}, so {alias!r} is the "
                    "fallback for every role name this policy doesn't define — "
                    "any caller reaches its grants by carrying an undefined "
                    f"name. Add an explicit least-privilege "
                    f"{DEFAULT_ROLE_NAME!r} role."
                ),
                source=source,
            )
        )

    # effective_tools, not tools: a default role that grants an admission or
    # agents rule (lowered to an ``agent.*`` key) is reachable by any undefined
    # role name too, and that is exactly the exposure this lint exists to catch.
    for tool, tool_policy in sorted(default_policy.effective_tools.items()):
        if tool_policy.mode not in GRANT_MODES:
            continue
        if any(
            tool in other.effective_tools
            and other.effective_tools[tool].mode in GRANT_MODES
            for other in others
        ):
            continue
        lints.append(
            PolicyLint(
                code="permissive-default",
                severity="warning",
                message=_exposed_grant_message(tool, tool_policy.mode, alias),
                source=source,
                tool=tool,
            )
        )

    if default_policy.default_policy.mode in GRANT_MODES and not any(
        other.default_policy.mode in GRANT_MODES for other in others
    ):
        lints.append(
            PolicyLint(
                code="permissive-default",
                severity="warning",
                message=(
                    f"the {DEFAULT_ROLE_NAME!r} role's default_policy is "
                    f"{default_policy.default_policy.mode!r}, so every tool not "
                    "listed anywhere is reachable by any caller carrying an "
                    f"unrecognised role name. Set it to 'deny' and grant tools "
                    "explicitly."
                ),
                source=source,
            )
        )
    return lints


# ---------------------------------------------------------------------------
# The one entry point over a resolved policy set (R-POL-003): every caller that
# reports lints on one goes through it, so a check added here reaches them all.
# ---------------------------------------------------------------------------


def analyze_policy(
    policy_set: PolicySet,
    *,
    manifest: AgentManifest | None = None,
    source: str | None = None,
) -> list[PolicyLint]:
    """Every check over a resolved policy set, most-severe first.

    Manifest-free: ``guard-divergence``, the ``default``-role exposure lints,
    ``unknown-root`` and ``negated-usage-cap``. With ``manifest``: ``unknown-guard`` / ``ambiguous-guard``
    and the ``unknown-tool`` / ``unknown-arg`` / ``unknown-skill`` drift, plus
    ``unknown-ctx`` when it declares an ``attributes_schema``.
    ``source`` attributes the findings to the file the policy came from.

    The drift runs on the resolved form, so it suits a single-file policy. A
    module-built one keeps :func:`check` / :func:`check_project`: linking drops a
    boundary fence on a misspelled tool, leaving the real tool uncapped with
    nothing left here to flag.
    """
    lints = _guard_divergence(policy_set, source=source)
    lints += check_default_role_exposure(policy_set, source=source)
    lints += _unknown_roots(policy_set, source=source)
    lints += _negated_usage_caps(policy_set, source=source)
    if manifest is not None:
        lints += lint_guards(policy_set, manifest, source=source)
        lints += _resolved_drift(policy_set, manifest, source=source)
        contract = _contract(manifest)
        if contract is not None:
            lints += _resolved_unknown_ctx(policy_set, contract, source=source)
    return sorted(lints, key=lambda lint: SEVERITY_RANK[lint.severity])


def _guard_divergence(policy_set: PolicySet, *, source: str | None) -> list[PolicyLint]:
    """Roles that set different guard settings. The runtime builds one guard
    pipeline per agent, so building a guarded agent from this policy raises."""
    try:
        policy_set.guard_stance()
    except PolicySetError as exc:
        return [PolicyLint("guard-divergence", "error", str(exc), source=source)]
    return []


def _resolved_drift(
    policy_set: PolicySet,
    manifest: AgentManifest,
    *,
    source: str | None,
) -> list[PolicyLint]:
    """Tools, arguments and skills each resolved role names that the manifest
    lacks.

    The resolved form of :func:`_modules_drift`. A rule on a missing tool is graded
    against the role's default, which the real tool falls through to (see
    :func:`_resolved_unknown_tool_severity`). A resolved deny is unconditional,
    so its constraints never run and are not checked; a grant's arg typo fails
    closed, or open under ``not`` (see :func:`_unknown_args`). An aliased
    ``default`` is reported under the role it aliases. Constraints that span
    tools are checked by :func:`_shared_constraint_drift`.
    """
    tool_props = _tool_props(manifest)
    skills = _manifest_skills(manifest)
    out: list[PolicyLint] = []
    for role in _reported_roles(policy_set):
        policy = policy_set.policy_for(role)
        rules, owner = policy.effective_tools, f"role {role!r}"
        out += _tool_drift(
            rules,
            tool_props,
            owner=owner,
            source=source,
            tier=None,
            default=policy.default_policy,
            role=role,
        )
        out += _skill_drift(
            rules, skills, owner=owner, source=source, tier=None, role=role
        )
    return out + _shared_constraint_drift(policy_set, tool_props, source=source)


def _granted_gate_args(policy: AgentPolicy) -> set[str]:
    """The args of the gate decisions ``policy`` can let through, which its
    policy-level constraints also run on. An unlisted reserved key is denied
    closed-world, and a deny never runs constraints, so only listed grants count."""
    return set().union(
        *(
            gate_args(key)
            for key, rule in policy.effective_tools.items()
            if is_reserved_key(key) and rule.mode != "deny"
        )
    )


def _reported_roles(policy_set: PolicySet) -> list[str]:
    """The roles to attribute lints to. ``default`` can be the very object of a
    named role -- inferred by the loader, or named by an explicit ``default=`` --
    and is then left out, so its findings carry the name the author wrote."""
    default_policy = policy_set.policy_for(DEFAULT_ROLE_NAME)
    default_is_alias = any(
        policy_set.policy_for(role) is default_policy
        for role in policy_set.roles
        if role != DEFAULT_ROLE_NAME
    )
    return [
        role
        for role in policy_set.roles
        if not (role == DEFAULT_ROLE_NAME and default_is_alias)
    ]


def _shared_constraint_drift(
    policy_set: PolicySet,
    tool_props: dict[str, set[str]],
    *,
    source: str | None,
) -> list[PolicyLint]:
    """``args.<x>`` typos in constraints that span tools: the policy-level ones
    (every call) and ``default_policy``'s (every tool the role doesn't list).

    ``<x>`` is a typo only when no tool the constraint applies to accepts it;
    an arg some tools lack is the author's own fence on the others. Each arg is
    reported once, at its worst severity, naming the roles that carry it -- or
    none when every role does, as a file-level constraint is copied into each.
    """
    tool_args = set().union(*tool_props.values())
    roles = _reported_roles(policy_set)
    worst: dict[tuple[str, str], Severity] = {}
    carriers: dict[tuple[str, str], list[str]] = {}
    for role in roles:
        policy = policy_set.policy_for(role)
        every_arg = tool_args | _granted_gate_args(policy)
        scopes = [("policy-level", policy.constraints, every_arg)]
        fallthrough = [
            args
            for tool, args in tool_props.items()
            if tool not in policy.effective_tools
        ]
        # A deny default never evaluates its constraints.
        if fallthrough and policy.default_policy.mode != "deny":
            scopes.append(
                (
                    "default_policy",
                    policy.default_policy.constraints,
                    set().union(*fallthrough),
                )
            )
        for kind, constraints, valid in scopes:
            for arg, severity in _unknown_args(constraints, valid, False).items():
                _keep_worst(worst, (kind, arg), severity)
                carriers.setdefault((kind, arg), []).append(role)
    out: list[PolicyLint] = []
    for (kind, arg), severity in sorted(worst.items()):
        named = carriers[(kind, arg)]
        everywhere = len(named) == len(roles)
        where = "" if everywhere else " in " + ", ".join(f"role {r!r}" for r in named)
        out.append(
            PolicyLint(
                code="unknown-arg",
                severity=severity,
                message=(
                    f"a {kind} constraint{where} uses args.{arg}, which no tool "
                    "it applies to accepts"
                ),
                source=source,
                role=named[0] if len(named) == 1 and not everywhere else None,
            )
        )
    return out


def _unknown_roots(policy_set: PolicySet, *, source: str | None) -> list[PolicyLint]:
    """Constraint paths no call ever sets, such as ``user.department`` or
    ``role.name``: the constraint loads, then the path is always missing.

    Every constraint that runs is checked: policy-level, ``default_policy``'s and
    each rule's, a deny's excepted. Each path is reported once per tool whose
    rule reads it (once with no tool for the policy-level and
    ``default_policy`` constraints), at its worst severity (see
    :func:`_missing_refs`), naming that tool and the roles that carry it -- or
    no role when every role does, as :func:`_shared_constraint_drift` does."""
    roles = _reported_roles(policy_set)
    worst: dict[tuple[str, str | None], Severity] = {}
    carriers: dict[tuple[str, str | None], list[str]] = {}
    for role in roles:
        for tool, constraints in _live_constraints_by_tool(policy_set.policy_for(role)):
            for path, severity in _unset_paths([(constraints, False)]).items():
                _keep_worst(worst, (path, tool), severity)
                carriers.setdefault((path, tool), []).append(role)
    out: list[PolicyLint] = []
    for (path, tool), severity in sorted(worst.items(), key=_path_tool_order):
        where, role = _carried(tool, carriers[(path, tool)], roles)
        out.append(
            _unknown_root_lint(
                path, severity, where=where, role=role, tool=tool, source=source
            )
        )
    return out


def _role_carriers(
    policy_set: PolicySet,
    find: Callable[[AgentPolicy], dict[str, Severity]],
) -> list[tuple[str, Severity, str, str | None]]:
    """``(name, severity, where, role)`` for each name ``find`` reports over a
    reported role's policy, at its worst severity. ``where`` names the roles
    that carry it -- empty when every role does, as a file-level constraint is
    copied into each -- and ``role`` is the one carrier, if one."""
    roles = _reported_roles(policy_set)
    worst: dict[str, Severity] = {}
    carriers: dict[str, list[str]] = {}
    for role in roles:
        for name, severity in find(policy_set.policy_for(role)).items():
            _keep_worst(worst, name, severity)
            carriers.setdefault(name, []).append(role)
    out: list[tuple[str, Severity, str, str | None]] = []
    for name, severity in sorted(worst.items()):
        named = carriers[name]
        everywhere = len(named) == len(roles)
        where = "" if everywhere else " in " + ", ".join(f"role {r!r}" for r in named)
        role = named[0] if len(named) == 1 and not everywhere else None
        out.append((name, severity, where, role))
    return out


def _path_tool_order(item: tuple[tuple[str, str | None], object]) -> tuple[str, str]:
    """Sorts ``((path, tool), _)`` by path, then tool, the policy-wide one
    (no tool) first."""
    (path, tool), _ = item
    return (path, tool or "")


def _carried(
    tool: str | None, named: list[str], roles: list[str]
) -> tuple[str, str | None]:
    """The ``where`` clause of a constraint lint, and the role it names when
    only one carries it: the tool whose rule the constraint is on, then the
    roles carrying it, unless every role does (:func:`_strip_roles` in the
    platform's apply checks drops that role clause)."""
    everywhere = len(named) == len(roles)
    where = f" on tool {tool!r}" if tool else ""
    if not everywhere:
        where += " in " + ", ".join(f"role {r!r}" for r in named)
    role = named[0] if len(named) == 1 and not everywhere else None
    return where, role


def _module_unknown_roots(
    boundaries: list[ModuleContent], capabilities: list[ModuleContent]
) -> list[PolicyLint]:
    """The module form of :func:`_unknown_roots`, attributed to each module.
    Modules reject policy-level and ``default_policy`` constraints, so only
    rules carry any; a boundary deny's run inside the ``not (...)`` the linker
    wraps it in."""
    out: list[PolicyLint] = []
    for module, tier in _tiered(boundaries, capabilities):
        worst = _unset_paths(
            (tp.constraints, _runs_negated(tier, tp.mode))
            for tp in module.policy.effective_tools.values()
        )
        out += [
            _unknown_root_lint(path, severity, source=module.source, tier=tier)
            for path, severity in sorted(worst.items())
        ]
    return out


def _unset_paths(groups: Iterable[tuple[list[str], bool]]) -> dict[str, Severity]:
    """Each path no call sets over ``(constraints, negated)`` groups, at its
    worst severity."""
    return _worst_refs(
        groups, lambda c, negated: _missing_refs(c, negated, _unset_path)
    )


def _worst_refs(
    groups: Iterable[tuple[list[str], bool]],
    find: Callable[[list[str], bool], dict[str, Severity]],
) -> dict[str, Severity]:
    """What ``find`` reports over ``(constraints, negated)`` groups, each name
    at its worst severity."""
    worst: dict[str, Severity] = {}
    for constraints, negated in groups:
        for name, severity in find(constraints, negated).items():
            _keep_worst(worst, name, severity)
    return worst


def _unknown_root_lint(
    path: str,
    severity: Severity,
    *,
    source: str | None,
    where: str = "",
    role: str | None = None,
    tool: str | None = None,
    tier: LayerKind | None = None,
) -> PolicyLint:
    """One ``unknown-root``. A ``consts.<name>`` path is valid as a comparison
    operand but reaches here from ``count()`` / ``every()`` / ``any()``, which
    read a field path, never a constant, so it gets its own advice."""
    if path.startswith("consts."):
        why = (
            "count(), every() and any() read a field path, not a constant; "
            "compare against the constant instead, or inline its list"
        )
    else:
        why = (
            f"no call sets it. A path starts with {_ROOT_PREFIXES}, and "
            "role and tool are plain strings"
        )
    return PolicyLint(
        code="unknown-root",
        severity=severity,
        message=f"a constraint{where} reads {path}: {why}",
        source=source,
        tier=tier,
        role=role,
        tool=tool,
    )


def _negated_usage_caps(
    policy_set: PolicySet, *, source: str | None
) -> list[PolicyLint]:
    """``agent_usage.*`` or ``user_usage.*`` paths under an odd number of
    ``not``, as errors, once per tool whose rule reads them, as
    :func:`_unknown_roots` reports. Only under ``on_unavailable: deny``: under
    ``allow`` every known path holds a ledger value, so nothing is missing."""
    if policy_set.usage_on_unavailable() is not OnUnavailable.DENY:
        return []
    roles = _reported_roles(policy_set)
    carriers: dict[tuple[str, str | None], list[str]] = {}
    for role in roles:
        for tool, constraints in _live_constraints_by_tool(policy_set.policy_for(role)):
            for path in _negated_usage_paths([(constraints, False)]):
                carriers.setdefault((path, tool), []).append(role)
    out: list[PolicyLint] = []
    for (path, tool), named in sorted(carriers.items(), key=_path_tool_order):
        where, role = _carried(tool, named, roles)
        out.append(
            _negated_usage_cap_lint(
                path, "error", where=where, role=role, tool=tool, source=source
            )
        )
    return out


def _module_negated_usage_caps(
    boundaries: list[ModuleContent], capabilities: list[ModuleContent]
) -> list[PolicyLint]:
    """The module form of :func:`_negated_usage_caps`. A module can't set
    ``usage:``, so the agent's fail mode is unknown here: a warning."""
    out: list[PolicyLint] = []
    for module, tier in _tiered(boundaries, capabilities):
        paths = _negated_usage_paths(
            (tp.constraints, _runs_negated(tier, tp.mode))
            for tp in module.policy.effective_tools.values()
        )
        out += [
            _negated_usage_cap_lint(path, "warning", source=module.source, tier=tier)
            for path in sorted(paths)
        ]
    return out


def _negated_usage_paths(groups: Iterable[tuple[list[str], bool]]) -> set[str]:
    """Each ``agent_usage.*`` or ``user_usage.*`` path read under an odd
    number of ``not`` over ``(constraints, negated)`` groups: the uses
    :func:`_missing_refs` grades ``error``."""
    return {
        path
        for constraints, negated in groups
        for path, severity in _missing_refs(constraints, negated, _usage_path).items()
        if severity == "error"
    }


def _usage_path(path: tuple[str, ...]) -> str | None:
    """``path`` dotted, if it reads a cross-run usage value (either root)."""
    if len(path) < 2 or path[0] not in USAGE_SCOPE_KIND_BY_ROOT:
        return None
    return ".".join(path)


def _negated_usage_cap_lint(
    path: str,
    severity: Severity,
    *,
    source: str | None,
    where: str = "",
    role: str | None = None,
    tool: str | None = None,
    tier: LayerKind | None = None,
) -> PolicyLint:
    """One ``negated-usage-cap``."""
    return PolicyLint(
        code="negated-usage-cap",
        severity=severity,
        message=(
            f"a constraint{where} reads {path} under an odd number of not (a "
            "boundary deny counts as one): under usage.on_unavailable: deny a "
            "missing value makes it true and the call passes; write the cap as "
            f"a plain comparison, such as {path} < N"
        ),
        source=source,
        tier=tier,
        role=role,
        tool=tool,
    )


def _live_constraints_by_tool(
    policy: AgentPolicy,
) -> list[tuple[str | None, list[str]]]:
    """The constraints that can run (policy-level, and every rule's but a
    deny's), by the tool whose rule carries them: None for the policy-level
    ones and ``default_policy``'s, which no single tool owns. A constraint
    lint names that tool, so the same defect repeated on another tool is a
    finding of its own (the platform's apply checks key on it)."""
    default = policy.default_policy
    out: list[tuple[str | None, list[str]]] = [
        (
            None,
            policy.constraints
            + (default.constraints if default.mode != "deny" else []),
        )
    ]
    out += [
        (name, rule.constraints)
        for name, rule in sorted(policy.effective_tools.items())
        if rule.mode != "deny"
    ]
    return out


def _unset_path(path: tuple[str, ...]) -> str | None:
    """``path`` dotted, if no call sets it. A lone identifier reaches here as
    a fact, or as the collection of ``count()`` / ``every()`` / ``any()``."""
    if path[0] in PATH_ROOTS or (len(path) == 1 and path[0] in FACTS):
        return None
    return ".".join(path)


# ---------------------------------------------------------------------------
# ``unknown-ctx``: a ``ctx.<key>`` the executing agent's declared contract lacks.
# Per agent only: an agent without an ``attributes_schema`` is never checked.
# ---------------------------------------------------------------------------

# The worst ``unknown-ctx`` a rule can raise: full when it runs for the agent,
# capped when only a key its manifest can't list (an MCP tool) would reach it.
_FULL: Severity = "error"
_CAPPED: Severity = "warning"


@dataclass(frozen=True)
class _Surface:
    """The tools, skills and sub-agents one manifest lists, as rule keys name
    them."""

    tools: frozenset[str]
    skills: frozenset[str]
    reaches: frozenset[str]

    @classmethod
    def of(cls, manifest: AgentManifest) -> _Surface:
        return cls(
            frozenset(tool.name for tool in manifest.tools),
            frozenset(canonical_skill_name(s.name) for s in manifest.skills or ()),
            frozenset(ref.name for ref in manifest.subagents or ()),
        )

    def lists(self, key: str) -> bool:
        """Whether this manifest lists what a rule on ``key`` governs."""
        if is_skill_key(key):
            return key.partition(":")[2] in self.skills
        target = agent_reach_target(key)
        if target is not None:
            return target in self.reaches
        return key in self.tools


@dataclass(frozen=True)
class _Contract:
    """The ``ctx.*`` keys one agent declares, what its manifest lists, and what
    the other known agents' manifests list."""

    agent: str
    keys: frozenset[str]
    surface: _Surface
    others: tuple[_Surface, ...] = ()

    def ceiling(self, key: str) -> Severity | None:
        """The worst severity a read in a rule on ``key`` gets: full when the
        rule runs for this agent (admission, egress, or a key its manifest
        lists); none when another agent's manifest lists the key, as the rule is
        that agent's; else capped, since a builder can miss what the agent has."""
        if key == AGENT_RUN_TOOL or key in EGRESS_TOOL_ARGS or self.surface.lists(key):
            return _FULL
        if any(other.lists(key) for other in self.others):
            return None
        return _CAPPED

    def default_ceiling(self, policy: AgentPolicy) -> Severity:
        """``default_policy``'s ceiling: full while a listed or egress tool
        has no rule of its own and so falls through to it, else capped."""
        reachable = self.surface.tools | EGRESS_TOOL_ARGS.keys()
        falls_through = not reachable <= policy.effective_tools.keys()
        return _FULL if falls_through else _CAPPED

    def listing(self, missing: str) -> str:
        """The declared keys as a message names them, those closest to
        ``missing`` first so a near-miss is never cut."""
        if not self.keys:
            return "no attributes"
        close = get_close_matches(missing, self.keys, n=_LISTED_ATTRIBUTES)
        names = close + sorted(self.keys.difference(close))
        listed = ", ".join(names[:_LISTED_ATTRIBUTES])
        rest = len(names) - _LISTED_ATTRIBUTES
        return f"{listed} and {rest} more" if rest > 0 else listed


def _contract(
    manifest: AgentManifest, others: Iterable[AgentManifest] = ()
) -> _Contract | None:
    """The caller attributes ``manifest`` declares; ``None`` without a contract.
    An empty schema is a contract declaring none."""
    schema = manifest.attributes_schema
    if schema is None:
        return None
    return _Contract(
        manifest.name,
        frozenset(schema.attributes),
        _Surface.of(manifest),
        tuple(map(_Surface.of, others)),
    )


def _contracts(
    manifest: AgentManifest | None, manifests: Mapping[str, AgentManifest] | None
) -> list[_Contract]:
    """Each agent's contract, aware of the other agents' manifests. A single
    ``manifest`` is the agent it names, not every agent: a contract never
    stands for another agent's."""
    candidates = [*(manifests or {}).values(), *([manifest] if manifest else [])]
    contracts = (
        _contract(candidate, candidates[:i] + candidates[i + 1 :])
        for i, candidate in enumerate(candidates)
    )
    return [c for c in contracts if c is not None]


def _capped_unknown_ctx(
    scopes: Iterable[tuple[list[str], bool, Severity | None]], contract: _Contract
) -> dict[str, Severity]:
    """Each ``ctx.<key>`` ``contract`` lacks over ``(constraints, negated,
    ceiling)`` scopes, its severity (see :func:`_missing_refs`) capped at the
    scope's ceiling, at its worst; a scope without a ceiling is skipped."""
    worst: dict[str, Severity] = {}
    for constraints, negated, ceiling in scopes:
        if ceiling is None:
            continue
        found = _unlisted_keys(_CTX_ROOT, constraints, contract.keys, negated)
        for key, severity in found.items():
            _keep_worst(worst, key, _capped(severity, ceiling))
    return worst


def _capped(severity: Severity, ceiling: Severity) -> Severity:
    """The less severe of ``severity`` and ``ceiling``."""
    return max(severity, ceiling, key=SEVERITY_RANK.__getitem__)


def _policy_unknown_ctx(
    policy: AgentPolicy, contract: _Contract
) -> dict[str, Severity]:
    """``unknown-ctx`` severities over one role's live constraints: policy-level
    ones run on every call, ``default_policy``'s and each rule's are capped by
    whether they run for this agent (see :class:`_Contract`)."""
    scopes: list[tuple[list[str], bool, Severity | None]] = [
        (policy.constraints, False, _FULL)
    ]
    if policy.default_policy.mode != "deny":
        default = policy.default_policy.constraints
        scopes.append((default, False, contract.default_ceiling(policy)))
    scopes += [
        (tp.constraints, False, contract.ceiling(tool))
        for tool, tp in policy.effective_tools.items()
        if tp.mode != "deny"
    ]
    return _capped_unknown_ctx(scopes, contract)


def _resolved_unknown_ctx(
    policy_set: PolicySet, contract: _Contract, *, source: str | None
) -> list[PolicyLint]:
    """``unknown-ctx`` over a resolved policy set: each key once, at its worst
    severity, naming the roles that carry it (see :func:`_role_carriers`)."""
    return [
        _unknown_ctx_lint(
            key,
            severity,
            contract,
            subject=f"a constraint{where}",
            source=source,
            role=role,
        )
        for key, severity, where, role in _role_carriers(
            policy_set, lambda policy: _policy_unknown_ctx(policy, contract)
        )
    ]


def _agent_unknown_ctx(
    contract: _Contract,
    boundaries: list[ModuleContent],
    library: list[ModuleContent],
    roles: RoleMatrix | None,
) -> list[PolicyLint]:
    """``unknown-ctx`` over the modules the contract's agent runs: the
    boundaries once, and per role the capabilities of its own cell, else the
    ``"*"`` cell. A matrix that doesn't resolve for it is reported as a
    ``link-error`` already."""
    try:
        cells = resolve_role_map(roles, library, contract.agent)
    except LinkError:
        return []
    lints = _modules_unknown_ctx(boundaries, [], contract)
    for role, caps in cells.items():
        lints += [
            replace(lint, role=role)
            for lint in _modules_unknown_ctx([], caps, contract)
        ]
    return [replace(lint, agent=contract.agent) for lint in lints]


def _modules_unknown_ctx(
    boundaries: list[ModuleContent],
    capabilities: list[ModuleContent],
    contract: _Contract,
) -> list[PolicyLint]:
    """``unknown-ctx`` per module, each key once at its worst severity, capped
    by whether the rule runs for the agent (see :meth:`_Contract.ceiling`); a
    boundary deny's constraints run under the ``not`` the linker wraps them in."""
    out: list[PolicyLint] = []
    for module, tier in _tiered(boundaries, capabilities):
        worst = _capped_unknown_ctx(
            (
                (tp.constraints, _runs_negated(tier, tp.mode), contract.ceiling(tool))
                for tool, tp in module.policy.effective_tools.items()
            ),
            contract,
        )
        out += [
            _unknown_ctx_lint(
                key,
                severity,
                contract,
                subject=repr(module.name),
                source=module.source,
                tier=tier,
            )
            for key, severity in sorted(worst.items())
        ]
    return out


def _unknown_ctx_lint(
    key: str,
    severity: Severity,
    contract: _Contract,
    *,
    subject: str,
    source: str | None,
    tier: LayerKind | None = None,
    role: str | None = None,
) -> PolicyLint:
    """One ``unknown-ctx``, naming the keys the agent does declare."""
    message = (
        f"{subject} reads {_CTX_ROOT}.{key}, which agent {contract.agent!r} "
        f"doesn't declare; it declares {contract.listing(key)}"
    )
    if severity == "error":
        message += (
            "; under an odd number of not it is always true, so the rule fails open"
        )
    return PolicyLint(
        code="unknown-ctx",
        severity=severity,
        message=message,
        source=source,
        tier=tier,
        role=role,
    )
