from dataclasses import asdict
from datetime import date, datetime
from enum import StrEnum
from typing import Annotated, Any, Final, Literal, Optional
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from hexgate_api.models import as_utc

# Ceiling for counters stored in ClickHouse UInt32 columns (schema.sql).
UINT32_MAX = 2**32 - 1


# ---------------------------------------------------------------------------
# M3 Phase 4 — Organization wire shapes
# ---------------------------------------------------------------------------

# What the dashboard's policy assistant may do in an org
# (``Organization.assistant_mode``).
AssistantMode = Literal["off", "read_only", "read_write"]


class OrgRead(BaseModel):
    """Shared base — what an org looks like over the wire."""

    id: str
    slug: str
    name: str
    created_at: datetime
    assistant_mode: AssistantMode


class OrgWithRole(OrgRead):
    """Org enriched with the caller's role. Returned by ``GET /v1/orgs``
    so the dashboard knows which actions the active user can take in
    each listed org without a second round-trip."""

    role: str  # "owner" | "admin" | "member"


class OrgCreate(BaseModel):
    """``POST /v1/orgs`` body.

    ``slug`` is optional — when omitted, the server derives one from
    ``name`` (sanitised + collision-fallback). Constraints match
    DNS-label rules + a 32-char ceiling so the slug fits comfortably
    in any URL we'd ever render.
    """

    name: str = Field(min_length=1, max_length=64)
    slug: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=32,
        # Lowercase letters, digits, hyphens. Must start with a letter
        # and not end with a hyphen — matches DNS-label conventions so
        # the slug can later double as a hostname/subdomain.
        pattern=r"^[a-z][a-z0-9-]*[a-z0-9]$|^[a-z]$",
    )


class OrgUpdate(BaseModel):
    """``PATCH /v1/orgs/{id}`` body. Every field optional; omitted
    fields are left unchanged on the row."""

    name: Optional[str] = Field(default=None, min_length=1, max_length=64)
    slug: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=32,
        pattern=r"^[a-z][a-z0-9-]*[a-z0-9]$|^[a-z]$",
    )
    assistant_mode: Optional[AssistantMode] = None


class AssistantToken(BaseModel):
    """``POST /v1/projects/{project_id}/assistant/token``: one message's token."""

    token: str
    expires_at: datetime
    # Whether the token carries policy:apply, so the assistant may save.
    can_write: bool


class AssistantConfig(BaseModel):
    """``GET /v1/projects/{project_id}/assistant/config``: what the tab shows."""

    enabled: bool
    mode: AssistantMode
    can_write: bool
    verified: bool


class SsoDomainRead(BaseModel):
    domain: str
    txt_name: str
    txt_value: str
    verified_at: Optional[datetime]

    @field_validator("verified_at")
    @classmethod
    def _assume_utc(cls, v: Optional[datetime]) -> Optional[datetime]:
        # SQLite hands back a naive datetime; the column is stored as UTC.
        return None if v is None else as_utc(v)


class SsoDomainVerified(BaseModel):
    """``POST /v1/orgs/{org_id}/sso/domains/{domain}/verify``."""

    verified_at: datetime

    @field_validator("verified_at")
    @classmethod
    def _assume_utc(cls, v: datetime) -> datetime:
        return as_utc(v)


class SsoConnectionRead(BaseModel):
    """``GET /v1/orgs/{org_id}/sso``: the org's IdP connection, never its secret."""

    protocol: str
    issuer: str
    # What the IdP knows Hexgate by. SAML: Hexgate's entity id (the Audience).
    client_id: str
    # Where the IdP sends a sign-in back; the owner registers it at the IdP.
    # SAML: the assertion consumer service URL.
    redirect_uri: str
    scopes: list[str]
    enforced: bool
    break_glass_user_id: Optional[str]
    # auth has no provider for this connection (its database was rebuilt):
    # sign-in fails until the owner enters the secret (SAML: the metadata) again.
    needs_secret: bool
    domains: list[SsoDomainRead]


_SsoText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class SsoConnectionPut(BaseModel):
    """``PUT /v1/orgs/{org_id}/sso``: create or replace the org's OIDC connection."""

    # Absent in every body sent before SAML existed.
    protocol: Literal["oidc"] = "oidc"
    issuer: Annotated[_SsoText, StringConstraints(max_length=2048)]
    client_id: Annotated[_SsoText, StringConstraints(max_length=512)]
    # Required on create and when issuer or client_id changes; absent keeps
    # the one auth holds.
    client_secret: Optional[
        Annotated[str, StringConstraints(min_length=1, max_length=4096)]
    ] = None
    # Required: an omitted list must not read as "remove every domain".
    domains: list[str]


class SsoSamlConnectionPut(BaseModel):
    """``PUT /v1/orgs/{org_id}/sso`` for a SAML IdP: its metadata, pasted or by URL.

    The metadata is read once and not kept.
    """

    protocol: Literal["saml"]
    # parse_metadata caps it, in bytes.
    metadata_xml: Optional[_SsoText] = None
    metadata_url: Optional[Annotated[_SsoText, StringConstraints(max_length=2048)]] = (
        None
    )
    domains: list[str]

    @model_validator(mode="after")
    def _one_source(self) -> "SsoSamlConnectionPut":
        if (self.metadata_xml is None) == (self.metadata_url is None):
            raise ValueError("give metadata_xml or metadata_url")
        return self


class SsoConnectionPatch(BaseModel):
    """``PATCH /v1/orgs/{org_id}/sso``: who must use SSO. An absent field is kept."""

    enforced: Optional[bool] = None
    # The owner still allowed a password login; null clears it and ends
    # enforcement.
    break_glass_user_id: Optional[str] = None


class SsoDiscovered(BaseModel):
    """``GET /v1/auth/sso/discover``: the provider to start the sign-in with."""

    provider_id: str


class SsoExchange(BaseModel):
    """``POST /v1/auth/sso/exchange``: auth's hand-off token, in the body only."""

    token: Annotated[str, StringConstraints(min_length=1, max_length=8192)]


class MemberRead(BaseModel):
    """Row in ``GET /v1/orgs/{org_id}/members``.

    Keeps ``email`` on the row even though the relationship is on
    ``user_id`` — the dashboard's member list renders ``<email> · <role>``
    per row, so denormalizing the email here saves a JOIN-per-row
    on the frontend.
    """

    user_id: str
    email: str
    role: str  # "owner" | "admin" | "member"
    joined_at: datetime


class MemberUpdate(BaseModel):
    """``PATCH /v1/orgs/{id}/members/{user_id}`` body.

    Only ``role`` is mutable — promoting / demoting an existing
    member. Adding a member happens via the invitation flow (Phase 4
    step 4); removing is ``DELETE`` (step 3); changing the user's
    email is a self-service action on the user itself, not here.
    """

    role: str = Field(pattern="^(owner|admin|member)$")


# ---------------------------------------------------------------------------
# M3 Phase 4 step 4 — Invitations
# ---------------------------------------------------------------------------


class InvitationCreate(BaseModel):
    """``POST /v1/orgs/{org_id}/invites`` body."""

    email: EmailStr
    role: str = Field(pattern="^(owner|admin|member)$")


class InvitationRead(BaseModel):
    """Row in ``GET /v1/orgs/{org_id}/invites`` — pending invitations
    visible to org admins/owners.

    The invitation ``id`` IS exposed here despite doubling as the
    magic-link token. Reasoning: the strict email-match guard on
    ``POST /invites/{id}/accept`` is the load-bearing protection —
    even with the URL, only the invited email's signed-in user can
    accept. Hiding the id from this admin-only list was earlier
    defense-in-depth, but the dashboard needs to address invitations
    to cancel them, and adding a parallel "DELETE by email" endpoint
    just to avoid surfacing the id would cost more code than it buys.
    """

    id: str
    email: str
    role: str
    invited_by_email: str
    expires_at: datetime
    created_at: datetime


class ProjectCreate(BaseModel):
    """``POST /v1/orgs/{org_id}/projects`` body. Name only — projects
    don't have user-visible slugs today; dashboards address by name,
    the API by UUID. Slugs can land later when a URL like
    ``/orgs/acme/projects/customer-bot`` becomes a need."""

    name: str = Field(min_length=1, max_length=64)


class ProjectRead(BaseModel):
    """Wire shape for project read endpoints. Mirrors the columns the
    dashboard cares about on the row — the WASM bundle and version
    fields live on the existing ``AgentRead`` shape for individual
    agents, not here."""

    id: str
    org_id: str
    name: str
    created_at: datetime


class ProjectUpdate(BaseModel):
    """``PATCH /v1/projects/{project_id}`` body. Rename only for now;
    moving a project to a different org is its own larger feature
    (transfer + ownership change + member-access reconciliation) that
    doesn't land in Phase 4."""

    name: str = Field(min_length=1, max_length=64)


# ---------------------------------------------------------------------------
# Ban wire shapes
# ---------------------------------------------------------------------------

# The two ban kinds. Kept as a closed set on the wire so a stray DB value can't
# slip past OpenAPI/Pydantic into the dashboard (writes are already gated by
# BanCreate + the ClickHouse Enum8).
BanType = Literal["agent", "user"]


class BanCreate(BaseModel):
    """``POST /v1/projects/{project_id}/bans`` body — exactly one target,
    matching ``ban_type`` (enforced below, so a bad shape is a 422)."""

    ban_type: str = Field(pattern="^(agent|user)$")
    target_agent_name: Optional[str] = Field(default=None, min_length=1, max_length=256)
    target_user_id: Optional[str] = Field(default=None, min_length=1, max_length=256)
    reason: Optional[str] = Field(default=None, max_length=1024)

    @model_validator(mode="after")
    def _check_target(self) -> "BanCreate":
        if self.ban_type == "agent":
            if not self.target_agent_name:
                raise ValueError("agent ban requires target_agent_name")
            if self.target_user_id is not None:
                raise ValueError("agent ban must not set target_user_id")
        else:  # "user"
            if not self.target_user_id:
                raise ValueError("user ban requires target_user_id")
            if self.target_agent_name is not None:
                raise ValueError("user ban must not set target_agent_name")
        return self


class BanRead(BaseModel):
    """A ban row for the dashboard, with its created/revoked audit trail."""

    id: str
    project_id: str
    ban_type: BanType
    target_agent_name: Optional[str]
    target_user_id: Optional[str]
    reason: Optional[str]
    created_by_user_id: str
    # Resolved from the User table for display; null if the account no longer
    # exists. The id above stays the stable key.
    created_by_email: Optional[str] = None
    created_at: datetime
    revoked_at: Optional[datetime]
    active: bool


class BanFeedEntry(BaseModel):
    """``GET /v1/bans`` shape — carries ``ban_id`` so the SDK gate can echo it
    into a ``BanEnforcementEvent``; no created_by/timestamps leak."""

    ban_id: str
    ban_type: str
    target_agent_name: Optional[str]
    target_user_id: Optional[str]
    reason: Optional[str]


class InvitationPreview(BaseModel):
    """``GET /v1/invites/{id}`` response — what the invitee sees on
    the accept landing page before clicking through.

    Public-readable: the invite id is unguessable (UUID v4) so anyone
    with the link can preview it. Includes the org's name/slug so the
    invitee knows what they're joining without needing an account
    yet. The accept POST is what requires authentication + a matching
    email.
    """

    email: str
    role: str
    invited_by_email: str
    org_id: str
    org_name: str
    org_slug: str
    expires_at: datetime


class TokenMintRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    scopes: list[str] = Field(default_factory=lambda: ["mint_user_token", "read_audit"])
    env: str = Field(default="test", pattern="^(test|live)$")
    # Whose key this is; defaults to the caller. 403 unless the caller is an
    # admin/owner and the target is a member of the project's org.
    owner_user_id: Optional[str] = Field(default=None, max_length=64)


class TokenActorFields(BaseModel):
    """The two actors on an API key, with emails resolved server-side.

    Same shape as :class:`BanRead`'s pair, so the dashboard never looks users
    up itself. All four are ``None`` for a system or pre-#160 key.
    """

    created_by_user_id: Optional[str] = None
    created_by_email: Optional[str] = None
    owner_user_id: Optional[str] = None
    owner_email: Optional[str] = None


class TokenListItem(TokenActorFields):
    id: str
    name: str
    masked: str  # e.g., "fty_live_8F3d…k29P"
    scopes: list[str]
    created_at: datetime
    last_used_at: Optional[datetime]


class TokenMintResponse(TokenActorFields):
    id: str
    name: str
    full: str  # only returned on mint
    masked: str
    scopes: list[str]
    created_at: datetime


class KeyIntrospection(BaseModel):
    """``GET /v1/me/key`` response — what a hexgate key resolves to.

    Used by the CLI to look up its own context at startup (project, env,
    scopes) without parsing the envelope. The token never round-trips —
    only its descriptive metadata. Authentication is the bearer itself,
    so possessing the key proves the right to read its description.
    """

    token_id: str
    name: str
    project_id: str
    env: str  # "test" | "live"
    scopes: list[str]


class AgentRead(BaseModel):
    id: str
    name: str
    agent_yaml: str
    policy_yaml: str
    system_md: str
    updated_at: datetime
    # Signed WASM bundle compiled from policy_yaml at save time. Null when
    # the platform couldn't compile (opa missing or bad policy) — the SDK
    # then falls back to the pydantic engine. wasm + signature are base64;
    # manifest is the exact signed JSON text (verified over its bytes).
    bundle_wasm_b64: Optional[str] = None
    bundle_manifest: Optional[str] = None
    bundle_signature_b64: Optional[str] = None


class AgentUpdate(BaseModel):
    agent_yaml: str | None = None
    policy_yaml: str | None = None
    system_md: str | None = None


# --- AI Act classification ---------------------------------------------------
#
# The operator asserts these values; the platform records them and judges
# nothing about them. The two closed sets below are wire-shape guards only —
# the completeness rule keys off ``risk_tier == "high_risk"`` by exact string,
# so a typo'd tier must be a 422 rather than a silently-not-high-risk entry.

OperatorRole = Literal["provider", "deployer"]
RiskTier = Literal["high_risk", "not_high_risk", "prohibited", "minimal"]


class AgentClassificationWrite(BaseModel):
    """``PUT …/agents/{name}/classification`` body.

    A full replace of the agent's entry, not a patch: the dashboard form
    submits every field, and an omitted field means the operator cleared it.
    Blank strings are normalised to null so a whitespace-only value doesn't
    read as a recorded assertion.

    ``extra="forbid"`` where the rest of this module takes pydantic's default,
    because replace semantics turn an ignored key into silent data loss: a
    misspelled ``risk_teir`` would not merely fail to set the tier, it would
    clear the tier already recorded, and still return 200.
    """

    model_config = ConfigDict(extra="forbid")

    intended_purpose: Optional[str] = Field(default=None, max_length=4096)
    operator_role: Optional[OperatorRole] = None
    risk_tier: Optional[RiskTier] = None
    annex_iii_point: Optional[str] = Field(default=None, max_length=32)
    oversight_owner_name: Optional[str] = Field(default=None, max_length=256)
    oversight_owner_contact: Optional[str] = Field(default=None, max_length=256)
    checker_last_update_date: Optional[date] = None

    @field_validator(
        "intended_purpose",
        "annex_iii_point",
        "oversight_owner_name",
        "oversight_owner_contact",
        mode="after",
    )
    @classmethod
    def _blank_to_none(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        stripped = value.strip()
        return stripped or None

    @model_validator(mode="after")
    def _assert_something(self) -> "AgentClassificationWrite":
        """Reject a body that asserts nothing at all.

        A partial entry is fine — the report carries it as incomplete. A
        wholly empty one is not: it would name an accountable recorder against
        zero assertions, and, since PUT replaces, wipe a complete entry and
        its original recorder if the form submitted before it had loaded.
        """
        if not any(self.model_dump().values()):
            raise ValueError("a classification must assert at least one field")
        return self


class AgentClassificationRead(BaseModel):
    """An agent's entry as the dashboard reads it.

    ``recorded`` is False when no entry has been saved yet — the GET still
    answers 200 with an empty entry (``intended_purpose`` prefilled from the
    manifest where there is one) so the form has something to open on, but
    nothing counts as recorded until the operator PUTs it.

    ``missing_fields`` names what completeness is still waiting on, in a fixed
    order, so the report and the dashboard agree on the wording.
    """

    agent_name: str
    intended_purpose: Optional[str] = None
    operator_role: Optional[str] = None
    risk_tier: Optional[str] = None
    annex_iii_point: Optional[str] = None
    oversight_owner_name: Optional[str] = None
    oversight_owner_contact: Optional[str] = None
    checker_last_update_date: Optional[date] = None
    recorded: bool
    recorded_by_user_id: Optional[str] = None
    recorded_at: Optional[datetime] = None
    complete: bool
    missing_fields: list[str] = Field(default_factory=list)


class PolicyValidationError(BaseModel):
    """One diagnostic from the policy-document linter.

    ``role`` is set when the failure was inside a specific entry of a
    role-aware ``policy.yaml``'s ``roles:`` section; ``None`` for errors
    at the top level (e.g. invalid YAML, schema violation).

    ``tool`` is the separate locus a lint can carry (``permissive-default``
    names the over-granted tool). It has its own field because the two read
    identically once rendered — a tool in the ``role`` slot looks like a role.
    """

    role: str | None = None
    tool: str | None = None
    line: int | None = None
    # The SDK finding's severity, when the diagnostic is one (``None`` for a
    # parse/schema error). A warning can still carry ``error``: an advisory
    # finding the runtime would stop cold on.
    severity: str | None = None
    message: str


class ValidatePolicyRequest(BaseModel):
    """Body for the policy-document validation endpoint.

    Validates a single ``policy.yaml`` text — either a flat single-policy
    shape or an inline-roles shape with a top-level ``roles:`` map. The
    endpoint runs the same parsing the SDK uses at enforcement time.
    """

    policy_yaml: str


class ValidatePolicyResponse(BaseModel):
    """Result of validating a policy document.

    ``ok`` is True when the document and every nested role parsed cleanly.
    ``errors`` carries per-issue diagnostics.

    ``warnings`` carries authoring lints and never affects ``ok``: a
    single-role agent's flat policy.yaml *is* the ``default`` role, so failing
    it would be wrong. CI opts in with ``--max-severity warning``.
    """

    ok: bool
    errors: list[PolicyValidationError] = Field(default_factory=list)
    warnings: list[PolicyValidationError] = Field(default_factory=list)


# --- Multi-module policy store (see docs/adr/R-POL-001) ----------------------


class PolicyModuleRead(BaseModel):
    tier: str  # "boundary" | "capability"
    path: str
    content: str
    content_hash: str
    updated_at: datetime


class PolicyModuleWrite(BaseModel):
    """Body for upserting a module. The tier + path come from the URL."""

    content: str


class RoleBindingsRead(BaseModel):
    """A project's role bindings as the ``(role, agent)`` matrix:
    ``role -> agent-or-"*" -> capability names``. The ``"*"`` agent is the
    generic default; a project written before the agent axis reads back with all
    capabilities under ``"*"``."""

    roles: dict[str, dict[str, list[str]]] = Field(default_factory=dict)


class RoleBindingsWrite(BaseModel):
    """Write role bindings. Accepts either the ``(role, agent)`` matrix
    (``role -> {agent: [caps]}``) or the flat form (``role -> [caps]``, applied to
    the generic ``"*"`` agent) — the service normalizes both, so a flat client
    stays valid."""

    roles: dict[str, dict[str, list[str]] | list[str]] = Field(default_factory=dict)


class ResolvedPolicyResponse(BaseModel):
    """The composed effective policy per role. Each value is an AgentPolicy dump."""

    roles: dict[str, dict] = Field(default_factory=dict)
    # Whether the project enforces this store at all (an entry policy.yaml or a
    # role binding). False: each agent enforces its own policy_yaml, and this
    # answer is the store's default view, which nothing enforces.
    modular: bool


class PolicyMatrixCell(BaseModel):
    """One role's standing authorisation for one tool, as the engine decides
    it (``hexgate.security.matrix.MatrixCell``). ``constraint`` is the composed
    condition, role-wide fence first; always null on a deny."""

    mode: Literal["allow", "approval", "deny"]
    constraint: str | None = None


class PolicyMatrixResponse(BaseModel):
    """Roles x tools for one agent's resolved policy. ``cells[tool][role]`` is
    complete for every listed tool; ``defaults[role]`` is the fallback for an
    ordinary tool outside ``tools`` (never for reserved ``agent.*`` keys, which
    are closed-world deny). ``aliased_default`` names the role copied into an
    undeclared ``default`` slot."""

    roles: list[str]
    tools: list[str]
    cells: dict[str, dict[str, PolicyMatrixCell]]
    defaults: dict[str, PolicyMatrixCell]
    aliased_default: str | None = None


class PolicyLintOut(BaseModel):
    """One analyzer lint, tagged with the role and the named agent it fired in
    (None if project-wide; ``agent`` is also None for the generic ``"*"`` view).
    A named agent's lint also names it in ``message``."""

    code: str
    severity: str
    message: str
    source: str | None = None
    line: int | None = None
    tier: str | None = None
    tool: str | None = None
    role: str | None = None
    agent: str | None = None

    @classmethod
    def from_lint(cls, lint: Any) -> "PolicyLintOut":
        """An SDK ``PolicyLint`` as its wire model. A named agent's lint also
        names it in the message, which is what the dashboard shows, unless the
        message names it already (a column's ``link-error`` from
        ``resolve_role_map``)."""
        out = cls(**asdict(lint))
        if lint.agent is not None and f"agent {lint.agent!r}" not in lint.message:
            out.message = f"agent {lint.agent!r}: {lint.message}"
        return out


class PolicyCheckResponse(BaseModel):
    """Lints over the resolved project, diagnostics-as-data (always 200)."""

    ok: bool
    lints: list[PolicyLintOut] = Field(default_factory=list)


# --- Compose file store (entry-file + import graph) --------------------------


class PolicyFileRead(BaseModel):
    name: str  # e.g. "policy.yaml", "caps/refunds.yaml"
    content: str
    content_hash: str  # hash of the parsed YAML: formatting and comments don't move it
    text_hash: str  # sha256 of the stored text: any edit moves it
    updated_at: datetime


class PolicyFileWrite(BaseModel):
    """Body for upserting a policy file. The name comes from the URL.

    ``base_hash`` is the ``text_hash`` the caller read. When given and different
    from the stored file's, or the file is missing, the write is refused as
    stale. ``if_absent`` guards a create: when set and the file exists, the
    write is refused as stale. With neither, nothing is checked. The two
    together are refused (422)."""

    content: str
    base_hash: str | None = None
    if_absent: bool = False

    @model_validator(mode="after")
    def _check_precondition(self) -> "PolicyFileWrite":
        if self.if_absent and self.base_hash is not None:
            raise ValueError("send base_hash or if_absent, not both")
        return self


class PolicyFileDraft(BaseModel):
    """An unsaved policy file, applied over the stored file of the same name, or
    beside the stored files when no file has that name yet."""

    name: str
    content: str


def _unique_draft_names(drafts: list[PolicyFileDraft]) -> list[PolicyFileDraft]:
    names = [d.name for d in drafts]
    if len(set(names)) != len(names):
        raise ValueError(f"each draft names a different file (got {names})")
    return drafts


# Several drafts at once, so a role change and the file it imports are checked
# together. Two drafts of one file would leave which one applies to list order.
PolicyFileDrafts = Annotated[list[PolicyFileDraft], AfterValidator(_unique_draft_names)]


# The request models below refuse unknown keys: a client still sending the
# old single-file body would otherwise have its draft dropped and be answered
# for the saved policy.
class PolicyPreviewRequest(BaseModel):
    """Draft files to resolve without saving — the editor's live preview."""

    model_config = ConfigDict(extra="forbid")

    drafts: PolicyFileDrafts = Field(default_factory=list)
    agent: str = "*"


class PolicyCheckRequest(BaseModel):
    """Draft files to lint as if they were saved."""

    model_config = ConfigDict(extra="forbid")

    drafts: PolicyFileDrafts = Field(default_factory=list)


class PolicyPreviewResponse(BaseModel):
    """The effective policy per role for the draft, plus any resolution lints."""

    resolved: dict[str, dict] | None = None
    matrix: PolicyMatrixResponse | None = None
    lints: list[PolicyLintOut] = Field(default_factory=list)


class PolicyGraphNode(BaseModel):
    """One node in the policy graph: an agent, a tool, an MCP tool, or a role."""

    id: str
    kind: str  # "agent" | "tool" | "mcp" | "role"
    label: str


class PolicyGraphEdge(BaseModel):
    """One directed edge: a tool call, an agent→agent reach (``via`` tool/handoff),
    or a role→agent admission. ``verdict`` is the composed mode; ``constraints`` the
    per-edge conditions; ``roles`` the roles it appears under."""

    source: str
    target: str
    kind: str  # "call" | "reach" | "admission"
    via: str | None = None  # "tool" | "handoff" (reach only)
    verdict: str  # "allow" | "approval_required" | "deny"
    constraints: list[str] = Field(default_factory=list)
    roles: list[str] = Field(default_factory=list)


class PolicyGraphResponse(BaseModel):
    """Nodes + edges for the resolved-policy graph view, plus every role across
    all agents (the role picker's options — independent of any role filter)."""

    nodes: list[PolicyGraphNode] = Field(default_factory=list)
    edges: list[PolicyGraphEdge] = Field(default_factory=list)
    roles: list[str] = Field(default_factory=list)
    modular: bool  # as on ResolvedPolicyResponse
    # The agents the policy declares ("*" included). An agent a grant only
    # reaches is a node, but not declared: it runs under the "*" view.
    declared_agents: list[str]


class RiskFactOut(BaseModel):
    """One allowed call whose risky ``argument`` (None for a destructive tool)
    the policy leaves open; see ``policy_modules.risk_facts``."""

    agent: str
    role: str
    tool: str
    kind: Literal[
        "unbounded_number", "host_without_allowlist", "destructive_without_approval"
    ]
    argument: str | None
    constraints_present: list[str]


class RiskFactsResponse(BaseModel):
    """Risk facts, plus the agents read without a registered manifest, whose
    facts can only come from tool names and HTTP egress."""

    # First, so a client that cuts a long answer keeps it.
    agents_without_manifest: list[str] = Field(default_factory=list)
    facts: list[RiskFactOut] = Field(default_factory=list)


class PolicyTestRequest(BaseModel):
    """A tool call to evaluate against the resolved policy for ``role`` + ``agent``."""

    model_config = ConfigDict(extra="forbid")

    role: str
    # The executing agent, "*" (the generic column) by default — matches
    # /policy/resolve and /policy/preview so the editor's panels agree.
    agent: str = "*"
    tool: str
    args: dict = Field(default_factory=dict)
    attributes: dict | None = None
    drafts: PolicyFileDrafts = Field(default_factory=list)  # unsaved edits


class PolicyDiffRequest(BaseModel):
    """Draft files to compare against the saved project, applied by file name."""

    model_config = ConfigDict(extra="forbid")

    drafts: Annotated[PolicyFileDrafts, Field(min_length=1)]


class PolicyGrantOut(BaseModel):
    """What one role may do with one tool: its mode and its constraints."""

    mode: str  # "allow" | "approval_required"
    constraints: list[str] = Field(default_factory=list)


class PolicyChangeOut(BaseModel):
    """One (agent, role, tool) whose grant the drafts change. ``None`` = not
    reachable. ``tool`` is ``agent:<name>`` for a reach, ``agent.run`` for
    admission (``agent.tool:<name>`` / ``agent.handoff:<name>`` when the two
    transfer modes change differently)."""

    agent: str
    role: str
    tool: str
    before: PolicyGrantOut | None
    after: PolicyGrantOut | None
    constraints_added: list[str] = Field(default_factory=list)
    constraints_removed: list[str] = Field(default_factory=list)


class PolicyAgentChangeOut(BaseModel):
    """An agent-level field (``guards`` or ``usage``) the drafts change, as its
    composed JSON value on each side. One per agent: it is the same on every
    role."""

    agent: str
    key: str  # "guards" | "usage"
    before: dict | None
    after: dict | None


class PolicyGateChangeOut(BaseModel):
    """An opt-in gate the drafts switch on or off for an agent. Each is on only
    while some role lists a key of its kind; switching one changes every role at
    once, including the as-tool and skill calls no per-tool row can show."""

    agent: str
    gate: str  # "admission" | "reach" | "tool_reach" | "skills"
    before: bool
    after: bool


class PolicyComposesOut(BaseModel):
    # None: no policy.yaml was saved, so the saved side was not compared.
    before: bool | None
    after: bool


class PolicyDiffResponse(BaseModel):
    """Only what changes. Empty lists with ``composes`` false on a side mean that
    side does not compose, so there was nothing to compare.

    Also the stored shape of ``assistant_change.effect``, read back through
    ``ChangeRead``: those rows are kept for the project's lifetime, so a new
    field here, or in a model nested in it, needs a default, and nothing is
    renamed or removed."""

    changes: list[PolicyChangeOut] = Field(default_factory=list)
    agent_changes: list[PolicyAgentChangeOut] = Field(default_factory=list)
    gate_changes: list[PolicyGateChangeOut] = Field(default_factory=list)
    agents_affected: list[str] = Field(default_factory=list)
    composes: PolicyComposesOut


class ChangeFileOut(BaseModel):
    """One file of an applied change. The ``before`` side is null for a file
    the change created."""

    name: str
    before_content: str | None
    before_hash: str | None
    after_content: str
    after_hash: str


class ChangeRead(BaseModel):
    """One applied policy change. ``samples``, ``checks`` and
    ``boundary_changes`` are returned as they were recorded; ``effect`` is the
    per-role diff computed before the save, read back as a diff response."""

    id: str
    project_id: str
    session_id: str | None
    created_by_user_id: str | None
    client_id: str | None
    summary: str
    created_at: datetime
    files: list[ChangeFileOut]
    samples: list[dict[str, Any]]
    checks: list[dict[str, Any]]
    boundary_changes: list[dict[str, Any]]
    effect: PolicyDiffResponse

    @field_validator("created_at")
    @classmethod
    def _assume_utc(cls, v: datetime) -> datetime:
        # SQLite hands back a naive datetime; the column is stored as UTC.
        return as_utc(v)


# What one apply may carry: each file's text, in UTF-8 bytes, and the counts.
APPLY_MAX_FILE_BYTES: Final = 256 * 1024
APPLY_MAX_FILES: Final = 10
APPLY_MAX_SAMPLES: Final = 20


class PolicyApplyFile(PolicyFileDraft):
    """One whole file to save. ``base_hash`` is the ``text_hash`` the caller
    read; null means the file must not exist yet, never "skip the check"."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    base_hash: str | None

    @field_validator("content")
    @classmethod
    def _cap_size(cls, v: str) -> str:
        size = len(v.encode("utf-8"))
        if size > APPLY_MAX_FILE_BYTES:
            raise ValueError(
                f"a file is at most {APPLY_MAX_FILE_BYTES} bytes (got {size})"
            )
        return v


class PolicyApplySample(BaseModel):
    """A tool call and the outcome it must get with the change saved."""

    model_config = ConfigDict(extra="forbid")

    agent: str = "*"
    role: str
    tool: str
    args: dict = Field(default_factory=dict)
    attributes: dict = Field(default_factory=dict)
    expect: Literal["allow", "deny", "approval_required"]


class PolicyApplyRequest(BaseModel):
    """A policy change to check and, when every check passes, save at once.
    Files can be added or replaced, not deleted."""

    model_config = ConfigDict(extra="forbid")

    files: Annotated[
        list[PolicyApplyFile],
        Field(min_length=1, max_length=APPLY_MAX_FILES),
        AfterValidator(_unique_draft_names),
    ]
    summary: str = Field(max_length=2000)
    samples: list[PolicyApplySample] = Field(
        default_factory=list, max_length=APPLY_MAX_SAMPLES
    )
    # The assistant's chat session, opaque here; null from other clients.
    session_id: str | None = Field(default=None, max_length=64)


class PolicyApplyFileOut(BaseModel):
    """A saved file's ``text_hash`` before and after; ``before_hash`` is null
    for a file the change created."""

    name: str
    before_hash: str | None
    after_hash: str


class PolicyApplyResponse(BaseModel):
    """What an apply did. ``applied`` is true only when every check passed and
    the change was committed; ``change_id`` is set exactly then. ``checks`` and
    ``boundary_changes`` have the shape ``ChangeRead`` returns them in."""

    applied: bool
    change_id: str | None = None
    checks: list[dict[str, Any]]
    boundary_changes: list[dict[str, Any]] = Field(default_factory=list)
    files: list[PolicyApplyFileOut] = Field(default_factory=list)


class PolicyTestResponse(BaseModel):
    """The gate's verdict for a single evaluated tool call."""

    outcome: str  # "allow" | "deny" | "approval_required"
    reason: str | None = None
    violations: list[str] = Field(default_factory=list)
    hint: str | None = None
    # Whether the policy (the draft included) declares the request's agent; an
    # agent it does not declare was evaluated under the generic "*" view.
    agent_declared: bool
    declared_agents: list[str]  # as on PolicyGraphResponse


class UncoveredToolOut(BaseModel):
    """A manifest tool no rule names, or that a role whose default is looser
    than deny has no rule for. Its description is text the agent's code
    or a library wrote, so it goes out marked untrusted."""

    tool: str
    untrusted_description: str


class UncoveredSubagentOut(BaseModel):
    """A manifest sub-agent with a reach edge no rule names."""

    agent: str


class AgentCoverageOut(BaseModel):
    """One registered agent's coverage. ``has_policy`` is False when the
    project policy has no section for it (it enforces the ``"*"`` view) or, in
    a project without one, when its own stored policy is empty;
    ``has_manifest`` is False when no usable manifest is registered, so its
    empty lists mean "unknown", not "covered". An uncovered tool falls to its
    role's default, at worst ``default_policy``; an uncovered sub-agent is denied when ``reach_gated``
    and not checked at all otherwise. ``policy_error`` is True when the
    agent's own stored policy does not load: then ``default_policy`` and
    ``reach_gated`` are None and the empty lists mean "unknown"."""

    agent: str
    has_policy: bool
    has_manifest: bool
    policy_error: bool = False
    # The most permissive default any role applies to an uncovered tool:
    # "allow" | "approval_required" | "deny".
    default_policy: str | None = None
    reach_gated: bool | None = None
    uncovered_tools: list[UncoveredToolOut] = Field(default_factory=list)
    uncovered_subagents: list[UncoveredSubagentOut] = Field(default_factory=list)


class PolicyCoverageResponse(BaseModel):
    """Every registered agent's coverage, by agent name."""

    agents: list[AgentCoverageOut] = Field(default_factory=list)


class SimilarReasonsOut(BaseModel):
    """What two agents share: tool names, words of tool names, and role names."""

    shared_tools: list[str] = Field(default_factory=list)
    shared_name_words: list[str] = Field(default_factory=list)
    shared_roles: list[str] = Field(default_factory=list)


class SimilarSignalsOut(BaseModel):
    """How alike two agents are on each signal, 0 (nothing shared) to 1
    (identical), rarer features weighing more."""

    tools: float
    name_words: float
    roles: float


class SimilarAgentOut(BaseModel):
    """One registered agent that resembles the one asked about. ``score`` is
    0 to 1, the weighted sum of its ``signals``; when the agent asked about
    has no roles, none can be shared, so ``roles`` is left out and the other
    two weights are scaled to sum to 1. ``has_policy`` is False when the
    project policy does not name it (it enforces the ``"*"`` view) or its own
    stored policy is empty; ``roles`` are the roles the project policy gives
    it (none without a project policy). Read its policy with
    ``/policy/resolve?agent=`` where the project has a project policy, else
    from its own ``policy_yaml`` (``/agents/{name}``)."""

    agent: str
    score: float
    has_policy: bool
    roles: list[str] = Field(default_factory=list)
    signals: SimilarSignalsOut
    reasons: SimilarReasonsOut


class SimilarAgentsResponse(BaseModel):
    """The agents closest to ``agent``, best first. ``has_manifest`` False
    means ``agent`` has no usable manifest, so only shared roles could match."""

    agent: str
    has_manifest: bool
    matches: list[SimilarAgentOut] = Field(default_factory=list)


# --- Agent manifest registration ---------------------------------------------
# These mirror hexgate/manifest/models.py so SDK and platform stay in sync.


class AgentFramework(StrEnum):
    HEXGATE = "hexgate"
    PYDANTIC_AI = "pydantic-ai"
    LANGCHAIN = "langchain"
    GOOGLE = "google"
    OPENAI = "openai"


class InputProperty(BaseModel):
    title: str
    type: str


class InputSchema(BaseModel):
    properties: dict[str, InputProperty]
    required: list[str]


class ToolDefinition(BaseModel):
    name: str
    description: Optional[str] = None
    input_schema: InputSchema


class SubagentRef(BaseModel):
    """A reach edge to a sub-agent (name + via), mirroring the SDK manifest.

    A flat named reference to a sibling agent — ``via`` is ``tool`` (agent-as-tool)
    or ``handoff`` (control transfer) — not a nested subtree.
    """

    name: str
    via: Literal["tool", "handoff"]


class SkillResources(BaseModel):
    """L3 contents of a skill, by name."""

    references: list[str] = Field(default_factory=list)
    assets: list[str] = Field(default_factory=list)
    scripts: list[str] = Field(default_factory=list)


class SkillDefinition(BaseModel):
    """One skill available to an agent, as discovered at registration.

    The SDK's caps (MAX_SKILLS, MAX_RESOURCES_PER_SKILL) and its same-name
    dedupe are deliberately not mirrored: it truncates before it sends, and
    the platform's job is to accept what it is given. Hashing is no argument
    either way — ``compute_manifest_hash`` runs over what the platform
    *parsed*, so it would stay self-consistent under a cap.
    """

    name: str
    description: str
    source: Optional[str] = None
    # None means the framework does not enumerate resources; an instance with
    # empty lists means it does and the skill ships none. Do not collapse.
    resources: Optional[SkillResources] = None
    allowed_tools: list[str] = Field(default_factory=list)
    additional_tools: list[str] = Field(default_factory=list)
    content_hash: Optional[str] = None


class GuardDefinition(BaseModel):
    """A guard declared on an agent, mirroring ``GuardManifest`` in the SDK.

    Surfaced so the platform can show which guards an agent ships with (and govern
    them by name via the policy ``guards:`` block). ``kind`` is a display hint —
    a built-in ``hexgate.plugins`` guard vs the developer's own code.
    """

    name: str
    position: Literal["before", "after"]
    tool_names: Optional[list[str]] = None
    observe: bool = False
    kind: Literal["official", "custom"]
    plugin_id: Optional[str] = None


class AttributeSpec(BaseModel):
    """One declared caller attribute, mirroring ``AttributeSpec`` in the SDK."""

    type: Literal["string", "integer", "boolean", "array[string]"]
    required: bool
    enum: Optional[list[str]] = None
    description: Optional[str] = None


class AttributesSchema(BaseModel):
    """The ``ctx.*`` contract an agent declares, mirroring the SDK's ``AttributesSchema``."""

    attributes: dict[str, AttributeSpec] = Field(default_factory=dict)


class AgentManifest(BaseModel):
    """Schema for the manifest of an agent."""

    name: str
    description: Optional[str] = None
    framework: AgentFramework
    model: Optional[str] = None
    system_prompt: Optional[str] = None
    tools: list[ToolDefinition]
    # Optional-None (not []) so an agent with no sub-agents hashes exactly as before
    # this field existed (compute_manifest_hash uses exclude_none).
    subagents: Optional[list[SubagentRef]] = None
    # None — not [] — when the framework has no skill concept, so
    # ``compute_manifest_hash`` (exclude_none=True) is unchanged for every
    # agent that has none.
    skills: Optional[list[SkillDefinition]] = None
    # None — not [] — when the agent declares no guards, same hash-continuity reason
    # (exclude_none); matches the SDK's GuardManifest/AgentManifest.guards default.
    guards: Optional[list[GuardDefinition]] = None
    # None — not an empty schema — when the agent declares no contract, same
    # hash-continuity reason (exclude_none); an empty schema means "sends none".
    attributes_schema: Optional[AttributesSchema] = None


class RegisterAgentRequest(BaseModel):
    manifest: AgentManifest


class RegisterAgentResponse(BaseModel):
    agent_id: str
    agent_version_id: str
    name: str
    version: int
    content_hash: str
    created: bool  # False if the same content_hash already existed (no-op)


class AgentManifestView(BaseModel):
    """Resolved latest manifest of an agent, for the dashboard read path.

    ``manifest`` is None when the Agent row exists but no AgentVersion has
    been registered yet.
    ``name`` lives on the envelope so the picker can display it directly.
    """

    name: str
    manifest: Optional[AgentManifest] = None
    version: Optional[int] = None
    content_hash: Optional[str] = None
    updated_at: datetime


# --- Audit event ingest ------------------------------------------------------


# Characters, as pydantic counts them. The usage read caps user_id at the same limit,
# so every id ingest accepts can be read back.
USER_ID_MAX_LENGTH: Final = 256


class AuditEnvelope(BaseModel):
    """Wire envelope shared by every audit event type.

    Narrower than the ClickHouse storage envelope: project_id (bearer),
    received_at (column default), and agent_version_id (platform lookup)
    are server-resolved and never trusted from the body.
    """

    event_id: UUID
    occurred_at: datetime
    agent_name: str = Field(min_length=1, max_length=256)
    session_id: str = Field(default="", max_length=128)
    user_id: str = Field(default="", max_length=USER_ID_MAX_LENGTH)

    @field_validator("occurred_at")
    @classmethod
    def _assume_utc(cls, v: datetime) -> datetime:
        # Naive input is UTC, matching the DateTime64(3, 'UTC') storage column.
        return as_utc(v)


class AuditOutcome(StrEnum):
    ALLOW = "allow"
    DENY = "deny"
    NEEDS_APPROVAL = "needs_approval"


class DecisionEvent(AuditEnvelope):
    """One policy decision; mirrors the policy_decision table."""

    tool_name: str = Field(min_length=1, max_length=256)
    outcome: AuditOutcome
    # Ingest-only compatibility shim for SDKs released before multi-role
    # (<= 0.2.11), which send this instead of ``user_roles``. Folded into
    # ``user_roles`` by insert_decision and never stored on its own — there
    # is no ``role`` column. Accepted, never emitted: current SDKs omit it.
    role: str = Field(default="", max_length=256)
    # Distinct roles the SDK evaluated, in caller order. Advisory +
    # client-assertable like ``role`` / ``user_id``. Caps mirror ``violations``;
    # the list cap matches the SDK's MAX_EVALUATED_ROLES.
    user_roles: list[Annotated[str, StringConstraints(max_length=256)]] = Field(
        default_factory=list, max_length=32
    )
    # Role whose policy granted (or gated) the call; "" on a full deny, or from
    # an older SDK.
    deciding_role: str = Field(default="", max_length=256)
    error_type: str = Field(default="", max_length=64)
    reason: str = Field(default="", max_length=4096)
    # Per-item cap so 64 unbounded strings can't smuggle a multi-MB body.
    violations: list[Annotated[str, StringConstraints(max_length=1024)]] = Field(
        default_factory=list, max_length=64
    )
    # Byte caps enforced after serialization in audit.insert_decision.
    hint: Optional[dict] = None
    arguments: Optional[dict] = None
    # Caller ABAC bag (the ``ctx.*`` namespace) the decision was evaluated
    # against. Advisory: contextvar-sourced and client-assertable, exactly like
    # ``role`` and ``user_id``.
    attributes: Optional[dict] = None
    # Run attribution — same advisory + client-assertable tier as user_id /
    # user_roles. Populated from hexgate/security/enforcer.py's run_ns dict;
    # an SDK that doesn't yet send it, and a decision made outside a run
    # scope, omit run_id here and the platform substitutes the zero UUID at
    # insert time (core.clickhouse.ZERO_RUN_ID) — never NULL.
    run_id: Optional[UUID] = None
    # Upper bound for the same reason as the usage counters below: the columns
    # are UInt32, and an over-range value that passes validation is a permanent
    # insert error the enricher retries forever instead of DLQ-ing the span.
    run_tool_calls: int = Field(default=0, ge=0, le=UINT32_MAX)
    run_llm_calls: int = Field(default=0, ge=0, le=UINT32_MAX)
    run_denials: int = Field(default=0, ge=0, le=UINT32_MAX)
    run_total_tokens: int = Field(default=0, ge=0, le=UINT32_MAX)
    run_elapsed_ms: int = Field(default=0, ge=0, le=UINT32_MAX)


class LlmInvocationEvent(AuditEnvelope):
    """One LLM invocation; mirrors the llm_invocation table."""

    model: str = Field(min_length=1, max_length=256)
    # The upper bound mirrors the UInt32 columns in schema.sql. Without it an
    # over-range value (e.g. latency sent in ns) passes validation and only
    # fails at insert time — a permanent ClickHouse error the enricher would
    # retry forever instead of rejecting the span to the DLQ.
    input_tokens: int = Field(ge=0, le=UINT32_MAX)
    output_tokens: int = Field(ge=0, le=UINT32_MAX)
    latency_ms: int = Field(ge=0, le=UINT32_MAX)
    status: str = Field(default="success", max_length=64)
    error_code: str = Field(default="", max_length=64)
    # Run attribution — same tier and same zero-UUID-at-insert-time
    # substitution as DecisionEvent.run_id.
    run_id: Optional[UUID] = None


class LlmMessageEvent(AuditEnvelope):
    """One LLM call's prompt delta and completion; mirrors the llm_message table.

    The three content fields are the official ``gen_ai.*`` shapes as JSON
    text, redacted and byte-capped by the enricher before validation. No
    ``max_length`` here on purpose: the caps truncate, and a bound on this
    model would turn an over-cap payload into a rejection — the column is an
    unbounded ``String``, so nothing downstream needs the guard either.
    """

    model: str = Field(min_length=1, max_length=256)
    # Identifies the message list this event appends to. One session can hold
    # several: the main run, each sub-agent and each handoff keeps its own, and
    # message_seq restarts at 0 in each. Each adapter builds it from a run id,
    # mostly plus the agent name, so it stays under agent_name's cap plus an id
    # prefix; the bound is sized for that, not for a session-wide path.
    turn_key: str = Field(min_length=1, max_length=512)
    # Counter within ``turn_key``; UInt32 column, same reasoning as the token
    # bounds on LlmInvocationEvent.
    message_seq: int = Field(ge=0, le=UINT32_MAX)
    # This event restates the whole list (the framework rewrote it) rather
    # than extending it.
    resynced: bool = False
    # Any content field below was cut to its cap — by the SDK before export,
    # by the enricher, or both.
    truncated: bool = False
    input_messages: str
    output_messages: str
    system_instructions: str = ""
    # Run attribution — same tier and same zero-UUID-at-insert-time
    # substitution as LlmInvocationEvent.run_id, so a transcript stays
    # attributable to its run when session_id is empty.
    run_id: Optional[UUID] = None


class AgentRunEvent(AuditEnvelope):
    """One admitted agent run; mirrors the agent_run table."""

    # Required, unlike the other events' run_id: this span only exists inside a
    # run scope, so a missing id is a malformed span, not an older SDK.
    run_id: UUID


class DecisionAccepted(BaseModel):
    """Response shape for POST /v1/audit/decisions."""

    event_id: UUID


class BanEnforcementEvent(AuditEnvelope):
    """One kill-switch ban enforcement; mirrors the ban_enforcement table."""

    ban_type: str = Field(pattern="^(agent|user)$")
    ban_id: str = Field(min_length=1, max_length=64)
    reason: str = Field(default="", max_length=1024)


class BanEnforcementAccepted(BaseModel):
    """Response shape for POST /v1/audit/ban-enforcements."""

    event_id: UUID


class LlmInvocationAccepted(BaseModel):
    """Response shape for POST /v1/audit/llm-invocations."""

    event_id: UUID


# --- Audit dashboard read models (mirror audit.py return shapes) -------------

AuditWindow = Literal["24h", "7d", "30d", "90d"]


class OutcomeCounts(BaseModel):
    """Decision counts by outcome plus the grand total for a slice."""

    all: int = 0
    allow: int = 0
    deny: int = 0
    needs_approval: int = 0


class AuditBreakdownRow(OutcomeCounts):
    """One agent/role/tool bucket; an empty role keeps its raw ``""`` key
    (the dashboard renders the "(none)" label — nothing is reserved on
    the wire).

    ``by_role`` counts membership — a caller carrying ``["billing", "support"]``
    lands in both — so its sums can exceed ``totals``. Every other breakdown
    stays one row per decision."""

    key: str


class AuditSummary(BaseModel):
    """Totals + breakdowns powering the KPI cards and breakdown panels."""

    totals: OutcomeCounts
    by_agent: list[AuditBreakdownRow]
    by_role: list[AuditBreakdownRow]
    by_tool: list[AuditBreakdownRow]
    by_user: list[AuditBreakdownRow]


class LlmInvocationTotals(BaseModel):
    """Call volume + token counts for a slice."""

    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0


class LlmInvocationBreakdownRow(LlmInvocationTotals):
    """One model/agent/user bucket."""

    key: str


class LlmInvocationSummary(BaseModel):
    """Totals + breakdowns powering the token-usage dashboard panel."""

    totals: LlmInvocationTotals
    by_model: list[LlmInvocationBreakdownRow]
    by_agent: list[LlmInvocationBreakdownRow]
    by_user: list[LlmInvocationBreakdownRow]


class AuditTimeseriesPoint(BaseModel):
    """One time bucket of the outcome-over-time chart."""

    bucket: datetime
    # Width of every bucket in the series, so the client never guesses it.
    bucket_minutes: int
    allow: int = 0
    deny: int = 0
    needs_approval: int = 0


class AuditDecisionRow(BaseModel):
    """One events-table row; hint/arguments/attributes are decoded JSON."""

    event_id: UUID
    occurred_at: datetime
    received_at: datetime
    agent_name: str
    agent_version_id: str = ""
    session_id: str = ""
    user_id: str = ""
    tool_name: str
    # No legacy ``role``: an SDK that sends one has it folded into ``user_roles``
    # at ingest, so every stored row speaks the same shape.
    user_roles: list[str] = Field(default_factory=list)
    deciding_role: str = ""
    outcome: AuditOutcome
    error_type: str = ""
    reason: str = ""
    violations: list[str] = Field(default_factory=list)
    hint: Any = None
    arguments: Any = None
    attributes: Any = None
    # None rather than the zero UUID the column stores for "outside a run".
    # The drawer passes this to the llm-messages read when session_id is empty.
    run_id: Optional[UUID] = None


class AuditDecisionPage(BaseModel):
    """A page of rows; ``total`` is the unpaginated match count."""

    rows: list[AuditDecisionRow]
    total: int
    limit: int
    offset: int


class LlmMessageRow(BaseModel):
    """One row of a session transcript, as the Audit drawer reads it.

    The three content fields are decoded from their stored JSON text, so a
    caller gets the ``gen_ai.*`` structures rather than strings to parse
    again; a value that no longer parses comes back as the raw text (see
    ``decode_json_column``). ``resynced`` / ``truncated`` are the UInt8 flags
    the reader needs to mark a row as restated history or as lossy.
    """

    event_id: UUID
    occurred_at: datetime
    received_at: datetime
    agent_name: str
    agent_version_id: str = ""
    session_id: str = ""
    user_id: str = ""
    model: str
    turn_key: str
    message_seq: int
    resynced: bool = False
    truncated: bool = False
    input_messages: Any = None
    output_messages: Any = None
    system_instructions: Any = None
    # None rather than the zero UUID the column stores for "outside a run":
    # the read surface says absent, it does not hand out a run id that joins
    # to nothing.
    run_id: Optional[UUID] = None


class LlmMessagePage(BaseModel):
    """A page of transcript rows, oldest first; ``total`` is the unpaginated
    match count for the session."""

    rows: list[LlmMessageRow]
    total: int
    limit: int
    offset: int


class BanEnforcementRow(BaseModel):
    """One blocked-attempt row for the Bans page. No tool/role/outcome
    or arguments/hint — a ban is refused before any tool call runs."""

    event_id: UUID
    occurred_at: datetime
    received_at: datetime
    agent_name: str
    session_id: str = ""
    user_id: str = ""
    ban_type: BanType
    ban_id: str
    reason: str = ""


class BanEnforcementPage(BaseModel):
    """A page of ban-enforcement rows; ``total`` is the unpaginated match count."""

    rows: list[BanEnforcementRow]
    total: int
    limit: int
    offset: int


# The four contract types plus "other" for anything a direct API caller stored
# that no contract can declare (float, null, object, mixed array).
ObservedAttributeType = Literal[
    "string", "integer", "boolean", "array[string]", "other"
]


class ObservedAttributeKey(BaseModel):
    """One ``ctx.*`` key across the window: its types, how many runs sent it, when last."""

    key: str
    types: list[ObservedAttributeType]
    runs: int
    share: float
    last_seen: datetime


class ObservedAttributeRun(BaseModel):
    """One run's latest bag, reduced to key → type. Values never leave ClickHouse."""

    # None for a decision made outside a run: it counts as its own run.
    run_id: Optional[UUID] = None
    occurred_at: datetime
    attributes: dict[str, ObservedAttributeType]


class ContextAttributesHistory(BaseModel):
    """Observed ``ctx.*`` keys for one agent, read from ``policy_decision``.

    ``runs_total`` counts every run in the window; ``share`` divides by it.
    ``runs_without_attributes`` counts runs that sent no attributes at all.
    ``unparsable_rows`` counts decision rows whose bag was skipped (truncated by
    the SDK, not JSON, or not an object). Keys matching the SDK's
    ``hexgate.audit.SENSITIVE_ATTR_KEY_RE`` (``token``, ``password``...) are
    stored redacted, so they read as ``string`` whatever type was sent."""

    # Validated as one tree, so this also covers the nested key and run models:
    # a value caught in a type slot must not reach the API log in the traceback.
    model_config = ConfigDict(hide_input_in_errors=True)

    agent: str
    window: AuditWindow
    runs_total: int
    runs_without_attributes: int
    unparsable_rows: int
    keys: list[ObservedAttributeKey]
    keys_truncated: bool
    recent: list[ObservedAttributeRun]


class AnomalySeverity(StrEnum):
    HIGH = "high"
    MEDIUM = "medium"


class AuditAnomaly(BaseModel):
    user_id: str
    severity: AnomalySeverity
    deny: int
    all: int
    deny_rate: float
    first_seen: datetime
    last_seen: datetime


# ---------------------------------------------------------------------------
# AI Act evidence report
# ---------------------------------------------------------------------------


class AiActReportCreate(BaseModel):
    """Generation request. Both bounds optional; the service defaults to the
    full retention window ending now, and clamps whatever is supplied to what
    the store can actually hold.

    Field names are ``from``/``to`` on the wire and
    ``period_start``/``period_end`` in Python, where ``from`` is a keyword.
    """

    model_config = {"populate_by_name": True}

    period_start: Optional[datetime] = Field(default=None, alias="from")
    period_end: Optional[datetime] = Field(default=None, alias="to")


class AiActReportSummary(BaseModel):
    """A history row: what was generated, over what, by whom, and its digest.

    ``annex_bytes`` is the signed byte length, not the row's storage size — a
    verifier checking the digest needs to know how much it should have.
    """

    id: str
    project_id: str
    period_start: datetime
    period_end: datetime
    generated_at: datetime
    # Both nullable: the row's actor FK degrades to NULL when the account is
    # erased (models.actor_fk_column). The annex itself keeps the attribution
    # — it is inside the signed bytes — so only this convenience view loses it.
    generated_by_user_id: Optional[str] = None
    generated_by_email: Optional[str] = None
    annex_sha256: str
    annex_bytes: int
    annex_filename: str
    signing_kid: str
    signature_b64: str


class AiActReportRead(AiActReportSummary):
    """A history row plus the annex itself, parsed.

    The parsed object is a convenience for a renderer; the signature covers the
    bytes served by the annex download, not a re-serialization of this field.
    """

    annex: dict
