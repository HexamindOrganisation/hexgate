import uuid
from datetime import date, datetime, timezone
from typing import Any, Optional

from sqlalchemy import (
    JSON,
    Column,
    DateTime,
    ForeignKey,
    Index,
    LargeBinary,
    String,
    text,
)
from sqlmodel import Field, Relationship, SQLModel, UniqueConstraint

from hexgate_api.constants import ASSISTANT_MODE_DEFAULT


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def as_utc(value: datetime) -> datetime:
    """Read a naive datetime as UTC; return an aware one unchanged.

    Every timestamp this API stores is UTC, but not every reader hands it back
    with its zone: SQLite (tests and local dev) returns naive values where
    Postgres returns aware ones, and clickhouse_connect returns
    ``DateTime64(_, 'UTC')`` columns naive. Comparing a naive value against
    :func:`utcnow` raises ``TypeError``, and serializing one drops the zone, so
    callers stamp it here first. An aware value is not converted to UTC; a
    caller that needs the UTC offset itself calls ``astimezone`` after.
    """
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def new_uuid_str() -> str:
    """Default factory for str-typed UUID primary keys.

    UUID-format string so the value is content-addressable and
    immutable across renames (the property we wanted for project IDs);
    str-typed so the column maps to TEXT on SQLite and VARCHAR on
    Postgres without a UUID column-type cascade. FastAPI Users'
    SQLAlchemyUserDatabase is generic over the ID type, so this works
    end-to-end without subclassing the library's UUID base class.
    """
    return str(uuid.uuid4())


# ---------------------------------------------------------------------------
# Identity + tenancy (M3 — multi-tenant platform)
#
# Three tables make Hexgate multi-tenant: ``User`` (a person), ``Organization``
# (a tenant — what customers see as their "workspace" or "team"), and
# ``OrganizationMember`` (the many-to-many that grants a user access to an
# org, with a role on the edge).
#
# Auth-specific columns on User (hashed_password, is_verified, OAuth accounts)
# land later when we wire FastAPI Users. For v1 schema, identity = an email
# we can correlate later; tenancy is the load-bearing structure that gates
# access to every other table.
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Control-plane actor trail (issue #160).
#
# NULL means "no human actor": a seed row, an SDK write from a key with no
# owner, or a row predating migrations/0002. There is no sentinel.
#
# These record the LAST writer, not history -- that is the audit_event log.
# Do not grow them into a change log.
# ---------------------------------------------------------------------------


def actor_fk_column(*, index: bool = False) -> Column:
    """A nullable ``user.id`` FK for the actor trail.

    ``ON DELETE SET NULL``: these are display-only, so a deleted account
    degrades them to "no actor" rather than blocking the delete. Columns with
    real semantics (``organization_member.user_id``, ``ban.created_by_user_id``)
    are not declared here -- those need a deletion flow, not a silent NULL.

    A factory, not a mixin: a ForeignKey shared across mapped classes would
    need ``declared_attr``, and each call returns a distinct Column.
    """
    return Column(String, ForeignKey("user.id", ondelete="SET NULL"), index=index)


class Organization(SQLModel, table=True):
    """A tenant. Customers see this as their workspace / team.

    All other tenant-scoped data (Projects, Agents via projects, etc.) hangs
    off ``Organization`` by FK. Tenant isolation is enforced at the API layer
    by checking ``OrganizationMember`` for the active user before every
    access to anything inside this org.
    """

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    # URL-safe stable identifier — used in human-facing URLs like
    # /orgs/{slug}/dashboard. Globally unique across the platform; mutable
    # (rarely — renaming the slug breaks bookmarks but that's the user's
    # call), but the immutable ``id`` is what every FK points at.
    slug: str = Field(index=True, unique=True)
    name: str
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # What the dashboard's policy assistant may do in this org: "off",
    # "read_only" or "read_write". It governs the assistant's own client only;
    # every other MCP client keeps the scopes its user granted it. The server
    # default matches migration 0006, so an API build that predates the column
    # can still insert an org once the migration has run.
    assistant_mode: str = Field(
        default=ASSISTANT_MODE_DEFAULT,
        sa_column_kwargs={"server_default": ASSISTANT_MODE_DEFAULT},
    )


class User(SQLModel, table=True):
    """A person. One email, one account, many org memberships.

    Columns mirror what FastAPI Users' ``SQLAlchemyBaseUserTable``
    exposes — ``hashed_password`` / ``is_active`` / ``is_verified`` /
    ``is_superuser`` are the protocol attributes its UserManager +
    SQLAlchemyUserDatabase look up by name. We declare them directly
    instead of inheriting the mixin so the column types stay aligned
    with the rest of our SQLModel-based tables (str ID, no UUID mixin).
    """

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    email: str = Field(index=True, unique=True)
    # Bcrypt/argon2 digest of the password; empty for OAuth-only users
    # who never set one (Phase 3c, Google sign-in). ``""`` not ``None``
    # because FastAPI Users' protocol types this as ``str``.
    hashed_password: str = Field(default="")
    # Soft-disable a user without deleting the row. Inactive users can't log in
    # but their projects + tokens stay intact for an admin to restore.
    is_active: bool = Field(default=True)
    # Platform-staff flag. No M3 routes check it yet; reserved for the
    # eventual /admin/* surface (impersonation, cross-org diagnostics, etc.).
    is_superuser: bool = Field(default=False)
    # Email verified via the magic-link flow (Phase 3b). Created users start
    # unverified; production gates destructive actions until verified.
    is_verified: bool = Field(default=False)
    # Raised to end every session: a cookie carries the value it was issued
    # under and is refused once this differs.
    session_epoch: int = Field(default=0, sa_column_kwargs={"server_default": "0"})
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )

    # Link to the provider rows (Google, GitHub, …) FastAPI Users uses to
    # find a returning OAuth user. ``lazy="selectin"`` so every User
    # fetch eagerly loads OAuth links via a second IN-clause query;
    # ``"joined"`` would do it in one SQL but produce duplicate rows
    # (one per OAuthAccount), which trips SQLAlchemy 2.0's "call
    # .unique()" guard inside fastapi-users-db-sqlalchemy's select().
    # selectin is the idiomatic load strategy for one-to-many.
    oauth_accounts: list["OAuthAccount"] = Relationship(
        sa_relationship_kwargs={"lazy": "selectin", "cascade": "all, delete-orphan"},
    )


class OAuthAccount(SQLModel, table=True):
    """Links a User to a (provider, account_id) tuple from an OAuth login.

    Created by FastAPI Users when an unknown Google account logs in
    (Phase 3c). The same User can have multiple OAuthAccount rows
    (Google + GitHub later); the unique constraint on
    ``(oauth_name, account_id)`` stops the same Google account from
    binding to two different Users.

    Columns mirror FastAPI Users' ``SQLAlchemyBaseOAuthAccountTable``
    protocol so :class:`SQLAlchemyUserDatabase` can read+write the
    table directly when wired with ``oauth_account_table=OAuthAccount``.
    """

    __tablename__ = "oauth_account"
    __table_args__ = (
        UniqueConstraint("oauth_name", "account_id", name="uq_oauth_provider_account"),
    )

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    user_id: str = Field(foreign_key="user.id", index=True)
    oauth_name: str  # "google" | "github" | ...
    access_token: str
    # Unix epoch seconds; can be None for providers that don't expire tokens.
    expires_at: Optional[int] = None
    refresh_token: Optional[str] = None
    # Provider's stable user identifier (Google's ``sub`` claim, GitHub's
    # numeric user id, etc.). Together with ``oauth_name`` it's the lookup
    # key when a returning user lands on /callback.
    account_id: str = Field(index=True)
    account_email: str


class OrganizationMember(SQLModel, table=True):
    """User <-> Organization edge, with a role.

    A user can belong to many orgs; an org can have many members. The
    unique constraint on (user_id, org_id) enforces "at most one
    membership per pair" — role changes update the existing row.

    Role is a string (not an Enum) so we can add ``billing_admin`` /
    ``read_only`` / etc. without an Alembic migration; validation happens
    at the API layer.
    """

    __tablename__ = "organization_member"
    __table_args__ = (UniqueConstraint("user_id", "org_id", name="uq_org_member"),)

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    user_id: str = Field(foreign_key="user.id", index=True)
    org_id: str = Field(foreign_key="organization.id", index=True)
    role: str  # "owner" | "admin" | "member"
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    # Who granted the access: on invite-accept the inviter, not the invitee
    # (already ``user_id`` on this row).
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class SsoConnection(SQLModel, table=True):
    """An org's company IdP (OIDC), one per org.

    The client secret is not here: the ``auth`` service holds the only copy.
    Every column ships with the table, including ones no route reads yet
    (``enforced``, ``break_glass_user_id``), because ``create_all`` never adds
    a column to a table that already exists.
    """

    __tablename__ = "sso_connection"

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    org_id: str = Field(foreign_key="organization.id", unique=True)
    # The ``auth`` service's provider id: "sso_" + 12 random url-safe chars,
    # so the redirect URI never reveals the org id.
    provider_id: str = Field(unique=True)
    protocol: str  # "oidc"
    issuer: str
    # First 16 hex chars of sha256(issuer), the namespace of the IdP's subs.
    issuer_key: str
    client_id: str
    enforced: bool = Field(default=False)
    # The one owner still allowed a password login once SSO is required.
    break_glass_user_id: Optional[str] = Field(
        default=None,
        sa_column=Column(String, ForeignKey("user.id", ondelete="SET NULL")),
    )
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class SsoDomain(SQLModel, table=True):
    """An email domain an SSO connection claims, proven by a DNS TXT record.

    Several orgs may claim one domain until one of them verifies it: an
    unverified claim blocks no one, so nobody can squat a customer's domain.
    The partial unique index holds one verified owner per domain.
    """

    __tablename__ = "sso_domain"
    __table_args__ = (
        Index(
            "uq_sso_domain_verified",
            "domain",
            unique=True,
            postgresql_where=text("verified_at IS NOT NULL"),
            sqlite_where=text("verified_at IS NOT NULL"),
        ),
    )

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    connection_id: str = Field(
        sa_column=Column(
            String,
            ForeignKey("sso_connection.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        )
    )
    # Lowercase, IDNA (punycode), no trailing dot.
    domain: str = Field(index=True)
    # The owner publishes it as TXT _hexgate-verification.<domain>.
    verification_token: str
    # Null until verified; routing and admission read verified rows only.
    verified_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    # When this org claimed the domain.
    claimed_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    # The owner whose PUT claimed it, kept while later PUTs keep the domain.
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # The owner who verified it: what routes the domain's sign-ins to this org.
    verified_by_user_id: Optional[str] = Field(
        default=None, sa_column=actor_fk_column()
    )


class SsoHandoffJti(SQLModel, table=True):
    """A hand-off token the SSO exchange accepted: each is accepted once.

    In the database rather than in memory, so a replay is refused across
    restarts, deploys and a second API process. A row outlives its token
    only until the next insert deletes it.
    """

    __tablename__ = "sso_handoff_jti"

    jti: str = Field(primary_key=True)
    # The token's exp plus the verifier's leeway: until then it could replay.
    expires_at: datetime = Field(sa_type=DateTime(timezone=True), index=True)


class OrganizationMemberRemoval(SQLModel, table=True):
    """A user removed from an org, so an SSO sign-in never adds them back.

    Written when a member is removed; deleted when they accept a new
    invitation to the org.
    """

    __tablename__ = "organization_member_removal"

    org_id: str = Field(
        sa_column=Column(
            String,
            ForeignKey("organization.id", ondelete="CASCADE"),
            primary_key=True,
        )
    )
    user_id: str = Field(
        sa_column=Column(
            String, ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
        )
    )
    # Lowercase, as at the removal: it outlives a change of the user's email,
    # after which an SSO sign-in with this address would be a new user's.
    email: str
    removed_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    removed_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class Invitation(SQLModel, table=True):
    """Pending invite to join an Organization. M3 Phase 4.

    The row's ``id`` doubles as the link token — emails embed
    ``${dashboard_url}/invites/{id}/accept``, and the accept handler
    looks the row up by id. Unguessable enough on its own (UUID v4);
    rate-limit the accept endpoint anyway. ``revoked_at`` /
    ``accepted_at`` are mutually exclusive terminal states; both null
    means the invite is still pending.

    The (email, org_id) pair is unique among NON-terminal rows — we
    enforce that at the service layer rather than via a partial unique
    index (which SQLite doesn't reliably support). A second invite to
    the same email replaces the first.
    """

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    org_id: str = Field(foreign_key="organization.id", index=True)
    # Lowercase email at insertion time so accept-by-email matching is
    # case-insensitive even on SQLite (no native CI collations).
    email: str = Field(index=True)
    # Role granted on accept. Validated against the role-permissions
    # matrix in hexgate_api.features.members.service (_can_invite_role) — caller can't escalate above
    # their own role.
    role: str
    invited_by_user_id: str = Field(foreign_key="user.id")
    expires_at: datetime = Field(sa_type=DateTime(timezone=True))
    accepted_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    revoked_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    revoked_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )


# ---------------------------------------------------------------------------
# Existing tables — Project gains an org_id FK so it inherits tenancy.
# ---------------------------------------------------------------------------


class Project(SQLModel, table=True):
    # Unique-per-org name. A duplicate Create lands the user back on
    # 409 so the UI prompts for a different name (most likely they
    # meant to switch into the existing one instead of creating
    # another). Doesn't constrain rename — the user can pick whatever
    # name they want, just not one already taken in this org.
    __table_args__ = (UniqueConstraint("org_id", "name", name="uq_project_org_name"),)

    # UUID, immutable. Existing seed (``support-bot``) is reseeded with the
    # fixed ``DEFAULT_PROJECT_ID`` UUID in seeds.py so dev environments stay
    # reproducible across rebuilds.
    id: str = Field(primary_key=True)
    # Project belongs to exactly one org. Tenant isolation is enforced by
    # checking the active user's OrganizationMember row for this org_id
    # before any access to project-scoped data.
    org_id: str = Field(foreign_key="organization.id", index=True)
    name: str
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class ApiKey(SQLModel, table=True):
    """A project's API key. Live while ``revoked_at`` is null; revoke is a soft
    delete keeping the who/when trail (the row is the audit record), same as
    :class:`Ban`.

    Every read path filters on ``revoked_at IS NULL`` -- including the Go
    Collector's snapshot query (``extension/hexgatebiscuitauth/cache.go``),
    which is the OTLP ingest path's only revocation check.

    Revoking also masks ``secret``: the retained row is an audit record, not a
    store of credentials that outlive their own revocation.

    ``owner_user_id`` is what makes offboarding possible: keys never expire, so
    removing a member sweeps the keys they own (``members.service``).
    """

    __tablename__ = "devtoken"  # historical name; renaming needs a migration

    id: str = Field(primary_key=True)
    project_id: str = Field(foreign_key="project.id", index=True)
    name: str
    prefix: str  # "fty_test" or "fty_live"
    secret: str  # full token value while live; replaced by its mask on revoke
    scopes_csv: str = ""  # comma-separated for now
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    last_used_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    revoked_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    revoked_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # Whose key this is, as distinct from who minted it. Indexed because
    # remove_member sweeps by it on every removal.
    owner_user_id: Optional[str] = Field(
        default=None, sa_column=actor_fk_column(index=True)
    )


# ---------------------------------------------------------------------------
# OAuth 2.1 authorization server (MCP clients log in as the user). Defined
# here, not in features/oauth/: api-init imports only this module before
# create_all, so a table declared in the feature slice is never created in
# deploy. Secrets are stored as SHA-256 hashes only.
# ---------------------------------------------------------------------------


class OAuthAuthorizationCode(SQLModel, table=True):
    """The one-time code handed to the client after consent, redeemed for
    tokens once, within about a minute, by the client that started the login.

    ``projects_csv`` is the project ids ticked at consent, kept apart from
    ``scopes_csv`` so a scope stays a scope. Never empty: a grant with no
    projects can do nothing.
    """

    __tablename__ = "oauth_authorization_code"

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    code_hash: str = Field(unique=True)
    user_id: str = Field(foreign_key="user.id")
    client_id: str  # the client's metadata document URL
    redirect_uri: str
    scopes_csv: str
    projects_csv: str
    resource: str
    code_challenge: str  # PKCE, S256 only
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    # Indexed for the background purge.
    expires_at: datetime = Field(sa_type=DateTime(timezone=True), index=True)
    used_at: Optional[datetime] = Field(default=None, sa_type=DateTime(timezone=True))
    # Set when the code is presented again after it was spent: it leaked. A
    # login the first redemption has not finished issuing is then refused.
    replayed_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )


class OAuthRefreshToken(SQLModel, table=True):
    """One login of one client for one user; what the user revokes to log a
    client out.

    Each refresh writes a new row with the same ``family_id`` (the ``id`` of
    the login's first token) and the same ``scopes_csv`` / ``projects_csv``,
    and revokes the old one with ``replaced_by_id`` set. Reusing a revoked
    token revokes every live row of the family, found by ``family_id``,
    unless it is a retry moments after the token was replaced.
    """

    __tablename__ = "oauth_refresh_token"

    id: str = Field(default_factory=new_uuid_str, primary_key=True)
    token_hash: str = Field(unique=True)
    user_id: str = Field(foreign_key="user.id", index=True)
    client_id: str
    client_name: str
    scopes_csv: str
    projects_csv: str
    resource: str
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    last_used_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    expires_at: datetime = Field(sa_type=DateTime(timezone=True))
    revoked_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    revoked_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # The code the login started from, copied at each rotation: replaying a
    # spent code revokes what it issued. No FK, so a code row can be deleted
    # while this row lives on for weeks.
    authorization_code_id: Optional[str] = Field(default=None, index=True)
    # Indexed: Postgres doesn't index a referencing FK, so every clean-up
    # DELETE would scan the table for rows pointing at the one removed.
    replaced_by_id: Optional[str] = Field(
        default=None, foreign_key="oauth_refresh_token.id", index=True
    )
    family_id: str = Field(index=True)


class Agent(SQLModel, table=True):
    __table_args__ = (
        UniqueConstraint("project_id", "name", name="uq_agent_project_name"),
    )

    id: str = Field(primary_key=True)
    project_id: str = Field(foreign_key="project.id", index=True)
    name: str = Field(index=True)
    agent_yaml: str  # manifest: name, model, tool list
    # Canonical policy document. May be a flat single-policy YAML (legacy
    # one-role-per-agent shape) or an inline-roles YAML with a top-level
    # ``roles:`` section. The SDK's load_policy_set_from_dict dispatches on
    # which shape is present.
    policy_yaml: str
    system_md: str = ""
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # The last human to author an edit. Not touched by ``recompile_project`` /
    # ``backfill_bundles``, which rebuild a derived artifact -- see
    # agents/service.py:_apply_bundle.
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())

    # Compiled + signed WASM bundle, produced from policy_yaml at save time
    # (see hexgate_api.features.agents.compiler.compile_bundle). Null when opa is unavailable or the
    # policy fails to compile — the SDK then falls back to the pydantic
    # engine on policy_yaml. The signature is over bundle_manifest's exact
    # bytes, signed by the platform's root key (the same key that signs
    # biscuits), so the SDK verifies it against the published JWKS pubkey.
    compiled_wasm: Optional[bytes] = Field(
        default=None, sa_column=Column(LargeBinary, nullable=True)
    )
    bundle_manifest: Optional[str] = None  # exact signed JSON bytes, as text
    bundle_signature: Optional[bytes] = Field(
        default=None, sa_column=Column(LargeBinary, nullable=True)
    )


class AgentVersion(SQLModel, table=True):
    __tablename__ = "agent_version"
    __table_args__ = (
        UniqueConstraint("agent_id", "version", name="uq_agent_version"),
        UniqueConstraint("agent_id", "content_hash", name="uq_agent_content_hash"),
    )

    id: str = Field(primary_key=True)
    agent_id: str = Field(foreign_key="agent.id", index=True)
    version: int
    description: Optional[str] = None
    content_hash: str
    manifest: Optional[dict] = Field(default=None, sa_column=Column(JSON))
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    # Immutable snapshot: creator only. From the registering key's owner, so
    # NULL for a system or pre-#160 key.
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class Tool(SQLModel, table=True):
    """One tool on one :class:`AgentVersion`.

    No actor trail: only ever written as part of a version snapshot, never
    mutated alone, so it inherits that version's. Exempted in
    ``tests/test_actor_columns.py``.
    """

    __tablename__ = "tool"
    __table_args__ = (
        UniqueConstraint("agent_version_id", "name", name="uq_tool_agent_version_name"),
    )

    id: str = Field(primary_key=True)
    agent_version_id: str = Field(foreign_key="agent_version.id", index=True)
    name: str
    description: Optional[str] = None
    input_schema: dict = Field(sa_column=Column(JSON, nullable=False))


class Skill(SQLModel, table=True):
    """One skill on one :class:`AgentVersion`.

    No actor trail, for the same reason as :class:`Tool`: only ever written as
    part of a version snapshot, never mutated alone, so it inherits that row's.
    Exempted in ``tests/test_actor_columns.py``.
    """

    __tablename__ = "skill"
    __table_args__ = (
        UniqueConstraint(
            "agent_version_id", "name", name="uq_skill_agent_version_name"
        ),
    )

    id: str = Field(primary_key=True)
    agent_version_id: str = Field(foreign_key="agent_version.id", index=True)
    name: str
    description: Optional[str] = None
    source: Optional[str] = None
    # NULL when the framework does not enumerate resources; a JSON object when
    # it does. The distinction is the point — an empty object means the skill
    # ships no resources, NULL means nobody looked.
    #
    # ``none_as_null`` is what makes that sentence true in SQL. Without it
    # SQLAlchemy persists Python None as the JSON scalar ``'null'``, which is
    # still distinguishable from ``{}`` in Python but makes
    # ``WHERE resources IS NULL`` match zero rows.
    resources: Optional[dict] = Field(
        default=None, sa_column=Column(JSON(none_as_null=True), nullable=True)
    )
    allowed_tools: list = Field(sa_column=Column(JSON, nullable=False))
    additional_tools: list = Field(sa_column=Column(JSON, nullable=False))
    content_hash: Optional[str] = None


# ---------------------------------------------------------------------------
# Kill switch — operator hard blocks that override policy at the SDK's
# invoke-time gate. v1 targets: a whole agent or a whole user_id.
# ---------------------------------------------------------------------------


class Ban(SQLModel, table=True):
    """A hard block overriding policy for one agent or user_id, project-scoped.

    Active while ``revoked_at`` is null; revoke is a soft delete keeping the
    who/when trail (the row is the audit record). One active ban per target,
    enforced in the service like :class:`Invitation` (no SQLite partial index).
    """

    id: str = Field(primary_key=True)  # new_id(Ban) -> "ban_…"
    project_id: str = Field(foreign_key="project.id", index=True)
    ban_type: str = Field(index=True)  # "agent" | "user"
    # Exactly one set, matching ban_type; a user ban leaves this null.
    target_agent_name: Optional[str] = Field(default=None, index=True)
    target_user_id: Optional[str] = Field(default=None, index=True)
    reason: Optional[str] = None
    created_by_user_id: str = Field(foreign_key="user.id", index=True)
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    revoked_at: Optional[datetime] = Field(
        default=None, sa_type=DateTime(timezone=True)
    )
    revoked_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


# ---------------------------------------------------------------------------
# Multi-module policy (see docs/adr/R-POL-001). A project's policy is composed
# from small modules in two tiers plus a role->capabilities binding, instead of
# one policy_yaml per agent. Both tables are project-scoped and purely additive
# (no change to Agent), so create_all picks them up with no migration.
# ---------------------------------------------------------------------------


class PolicyModule(SQLModel, table=True):
    """One boundary or capability module in a project's policy library.

    ``tier`` is the security tier (a string, per the no-migration convention),
    ``path`` the module name (e.g. ``read_only``, ``team_a/payments``). Unique
    per ``(project_id, tier, path)`` — the folder-plus-name identity the local
    loader uses, made explicit here since there is no folder on the platform.
    """

    __tablename__ = "policy_module"
    __table_args__ = (
        UniqueConstraint("project_id", "tier", "path", name="uq_policy_module_scope"),
    )

    id: str = Field(primary_key=True)  # new_id(PolicyModule) -> "pmd_…"
    project_id: str = Field(foreign_key="project.id", index=True)
    tier: str = Field(index=True)  # "boundary" | "capability"
    path: str
    content: str  # the module's YAML text
    content_hash: str  # sha256 of content, the module's stable identity
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class RoleBinding(SQLModel, table=True):
    """A project role: the capabilities it imports, per executing agent.

    A role is a binding, not a policy (see R-POL-001) — boundaries apply to
    every role and are never listed here. One row per ``(project_id, role)``.

    ``capabilities`` carries the ``(role, agent)`` matrix in its JSON value:
    a mapping ``{agent-or-"*": [capability names]}``. A legacy flat ``[names]``
    list is read as the generic ``{"*": [names]}`` agent — so the agent axis is
    a value-shape evolution with no schema change (the column stays JSON, the
    key stays ``(project_id, role)``).
    """

    __tablename__ = "role_binding"
    __table_args__ = (
        UniqueConstraint("project_id", "role", name="uq_role_binding_project_role"),
    )

    id: str = Field(primary_key=True)  # new_id(RoleBinding) -> "rbd_…"
    project_id: str = Field(foreign_key="project.id", index=True)
    role: str = Field(index=True)
    # list[str] (legacy flat) OR dict[agent, list[str]] (the matrix). Column is
    # JSON either way, so widening the value shape needs no migration.
    capabilities: list[str] | dict[str, list[str]] = Field(
        default_factory=dict, sa_column=Column(JSON, nullable=False)
    )
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    # No updated_* pair: ``set_roles`` replaces every row on each write, so a
    # row's creation IS its last write.
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())


class PolicyFile(SQLModel, table=True):
    """One file in a project's compose policy, addressed by ``name``.

    The entry file is ``policy.yaml``; other files are pulled in via ``import:``
    from it. Unlike :class:`PolicyModule` (the tier layout), a file has no tier —
    roles and imports live inside the file content, per the compose grammar. One
    row per ``(project_id, name)``; the SDK's compose loader reads ``content`` by
    ``name``, so a project is a small in-DB filesystem.
    """

    __tablename__ = "policy_file"
    __table_args__ = (
        UniqueConstraint("project_id", "name", name="uq_policy_file_project_name"),
    )

    id: str = Field(primary_key=True)  # new_id(PolicyFile) -> "pfl_…"
    project_id: str = Field(foreign_key="project.id", index=True)
    name: str = Field(index=True)  # e.g. "policy.yaml", "caps/refunds.yaml"
    content: str  # the file's YAML text
    content_hash: str  # sha256 of content, the file's stable identity
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    updated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    updated_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # The assistant_change that last wrote this file, or NULL when the last
    # write was a plain save. Like ``updated_by_user_id`` it names the LAST
    # writer only; the change row keeps the before and after text.
    updated_via_change_id: Optional[str] = Field(default=None, index=True)


# ---------------------------------------------------------------------------
# AI Act classification — the operator's own assertion about an agent, kept
# apart from ``Agent`` on purpose:
# ``Agent`` is what the agent is and enforces, written by the policy author and
# read on every bundle fetch; a classification is a different person's
# statement about the system, on a different cadence, needing its own
# provenance (``Agent.updated_at`` moves on every policy save). "Incomplete"
# then reads as *no row* rather than nine nullable columns on the hot table.
# ---------------------------------------------------------------------------


class AgentClassification(SQLModel, table=True):
    """One operator-recorded AI Act entry for an agent.

    Every descriptive column is nullable: an operator can save a partial entry
    and come back to it, and the report lists such an agent as *incomplete*
    rather than omitting it. The platform records the assertion and judges
    nothing about it — no check that a risk tier fits the agent's tool set.
    """

    __tablename__ = "agent_classification"
    __table_args__ = (UniqueConstraint("agent_id", name="uq_agent_classification"),)

    id: str = Field(primary_key=True)  # new_id(AgentClassification) -> "acl_…"
    # Unique: one current entry per agent. History is not kept in v0 — the
    # entry carries who recorded the latest assertion and when. No ``index=True``
    # — the unique constraint already indexes this single column (unlike
    # ``AgentVersion``, whose constraints are composite).
    agent_id: str = Field(foreign_key="agent.id")
    intended_purpose: Optional[str] = None  # Art. 3(12)
    operator_role: Optional[str] = None  # "provider" | "deployer"
    # "high_risk" | "not_high_risk" | "prohibited" | "minimal"
    risk_tier: Optional[str] = None
    annex_iii_point: Optional[str] = None  # e.g. "5(b)"; null when not high risk
    oversight_owner_name: Optional[str] = None  # Art. 26(2) named person
    oversight_owner_contact: Optional[str] = None
    # Revision of the compliance checker the operator relied on — Art. 6(4)
    # wants a documented assessment with a name and a date attached.
    checker_last_update_date: Optional[date] = None
    # Nullable, ``ON DELETE SET NULL``, like every other actor column: a GDPR
    # erasure request is a legal obligation with a deadline, and a schema that
    # answers it with a foreign-key error makes the required action fail. The
    # attribution is worth a lot here — it is the Art. 6(4) "who assessed
    # this" — but "we may be entitled to keep the name" is a retention
    # question, not a reason for DELETE to throw.
    #
    # So an erased recorder leaves the assertion standing with no name on it.
    # Note what that means TODAY: completeness does not look at this column, so
    # such an entry still reads as complete — a dated assessment with no
    # asserter. #246 covers both halves of the fix: anonymising the user row
    # instead of deleting it, so the trail survives erasure intact, and making
    # an unattributed entry read as needing re-confirmation.
    #
    # Rewritten on every PUT, so it names the LATEST recorder, not the creator
    # — v0 keeps no history (see the class docstring).
    recorded_by_user_id: Optional[str] = Field(
        default=None, sa_column=actor_fk_column(index=True)
    )
    recorded_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )


# -------------------------------------------------------------------------
# AI Act evidence report. One row per generated document, project-scoped and
# purely additive — create_all picks it up with no migration.
# ---------------------------------------------------------------------------


class AiActReport(SQLModel, table=True):
    """One generated AI Act evidence report.

    ``annex_json`` is the canonical artifact: the exact bytes the signature
    covers. The digest, signature and kid are derived from it at generation
    time and stored alongside, so verifying a report later never re-assembles
    it — a re-assembly would pick up events that arrived since, and produce a
    different digest for the same report id.

    The row is append-only. A report is evidence of what the platform held
    over a period; editing one would defeat the point of signing it.
    """

    __tablename__ = "ai_act_report"

    id: str = Field(primary_key=True)  # new_id(AiActReport) -> "rpt_…"
    project_id: str = Field(foreign_key="project.id", index=True)
    period_start: datetime = Field(sa_type=DateTime(timezone=True))
    period_end: datetime = Field(sa_type=DateTime(timezone=True))
    generated_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
    # actor_fk_column, not a hard FK: deleting a user who once generated a
    # report must not fail, and this column is display-only. The attribution
    # itself is not lost when it nulls — the annex records the requesting user
    # inside the bytes the signature covers, so the evidence keeps its
    # provenance even after the account is erased.
    generated_by_user_id: Optional[str] = Field(
        default=None, sa_column=actor_fk_column(index=True)
    )
    annex_json: str  # the exact signed bytes, as text
    annex_sha256: str
    # Stored rather than derived with ``len(annex_json.encode())`` on read: the
    # history endpoint would otherwise have to load every annex a project has
    # ever generated — hundreds of KB each — to produce one integer per row.
    # It is also the more correct place for it: the byte count is a property of
    # the artifact, fixed when the signature was taken over exactly these
    # bytes, and a verifier uses it to know how much it should have received.
    annex_bytes: int
    signature: bytes = Field(sa_column=Column(LargeBinary, nullable=False))
    signing_kid: str


# ---------------------------------------------------------------------------
# Policy changes saved through the apply route.
# ---------------------------------------------------------------------------


class AssistantChange(SQLModel, table=True):
    """One applied policy change: the files before and after, and its checks.

    Written once, in the same transaction as the file rows it changed, and
    never edited: it is the record of what was saved, by whom, and what the
    checks said at the time. Kept for the project's lifetime.

    ``files`` holds ``[{name, before_content, before_hash, after_content,
    after_hash}]``, at most 10 files of 256 KiB per side, so one row stays
    around 5 MiB. ``effect`` is the per-role diff computed before the save:
    once the files are stored they are the "after" side, and recomputing it
    would compare a project with itself.
    """

    __tablename__ = "assistant_change"

    id: str = Field(primary_key=True)  # new_id(AssistantChange) -> "chg_…"
    project_id: str = Field(foreign_key="project.id", index=True)
    # The assistant's chat session. It lives in the assistant's own database,
    # so there is no foreign key to point at; NULL from every other client.
    session_id: Optional[str] = None
    created_by_user_id: Optional[str] = Field(default=None, sa_column=actor_fk_column())
    # The OAuth client that applied the change, from its access token.
    client_id: Optional[str] = None
    summary: str
    files: list[dict[str, Any]] = Field(sa_column=Column(JSON, nullable=False))
    samples: list[dict[str, Any]] = Field(sa_column=Column(JSON, nullable=False))
    checks: list[dict[str, Any]] = Field(sa_column=Column(JSON, nullable=False))
    boundary_changes: list[dict[str, Any]] = Field(
        sa_column=Column(JSON, nullable=False)
    )
    effect: dict[str, Any] = Field(sa_column=Column(JSON, nullable=False))
    created_at: datetime = Field(
        default_factory=utcnow, sa_type=DateTime(timezone=True)
    )
