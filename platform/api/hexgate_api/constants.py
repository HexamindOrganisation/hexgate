"""Cross-domain constants: the triple-default seed identity + role names.

Kept in one place so every domain service (and the test suite) references the
same fixed UUIDs and role strings instead of redefining them.
"""

# Triple-default seed identity (M3). Fixed UUIDs so every fresh dev DB
# produces identical rows — tests and integration scripts can reference
# these constants directly instead of looking up by name.
#
# Production (hosted Hexgate) sets HEXGATE_SEED=skip to start with a
# truly empty DB. Self-hosters and `make platform-api` get a working
# install on first boot without any setup.
DEFAULT_ORG_ID = "00000000-0000-0000-0000-000000000001"
DEFAULT_ORG_SLUG = "default"
DEFAULT_ORG_NAME = "Default Organization"

DEFAULT_USER_ID = "00000000-0000-0000-0000-000000000002"
# ``.local`` is a reserved TLD per RFC 6762 — pydantic's EmailStr (used in
# fastapi-users' UserRead schema) rejects it, so /users/me crashes when the
# admin's email goes through serialization. Use ``.dev`` (a real TLD Google
# owns) so the email is syntactically valid while still clearly identifying
# this as the default-seed admin, not a real mailbox.
DEFAULT_USER_EMAIL = "admin@hexgate.dev"

DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000003"
DEFAULT_PROJECT_NAME = "support-bot"

DEFAULT_MEMBERSHIP_ID = "00000000-0000-0000-0000-000000000004"

DEFAULT_AGENT_NAME = "default"
PROTECTED_AGENT_NAMES = {DEFAULT_AGENT_NAME}

# Role constants — strings (not Enum) so we can add billing_admin etc.
# without a schema change. Validation happens at the API layer where
# clients send the value as a request body field.
ROLE_OWNER = "owner"
ROLE_ADMIN = "admin"
ROLE_MEMBER = "member"
ALL_ROLES = {ROLE_OWNER, ROLE_ADMIN, ROLE_MEMBER}

# An SSO identity's ``OAuthAccount.oauth_name`` is this plus the key of its
# IdP's issuer.
SSO_ACCOUNT_PREFIX = "sso:"

# An org's policy-assistant setting (``Organization.assistant_mode``) before
# anyone changes it. A string, like the roles; ``schemas.AssistantMode`` lists
# the values ``PATCH /v1/orgs/{org_id}`` accepts.
ASSISTANT_MODE_DEFAULT = "read_write"
# The ``client_id`` of every token the API mints for the policy assistant. No
# client row exists: the assistant compares this string.
ASSISTANT_CLIENT_ID = "hexgate-dashboard-assistant"

# OAuth 2.1 scopes an MCP client may request (the authorization server's
# scope registry). An unknown scope at /authorize is ``invalid_scope``, never
# silently dropped.
OAUTH_SCOPES = frozenset(
    {
        "policy:read",
        "policy:write",
        "policy:apply",
        "audit:read",
        "agents:read",
        "projects:read",
    }
)
# What the consent page shows for each scope; one entry per scope above.
OAUTH_SCOPE_DESCRIPTIONS = {
    "policy:read": "Read and check the policies of the projects you choose",
    "policy:write": "Save policy files in the projects you choose",
    "policy:apply": "Apply policy changes, after their checks pass, in the projects you choose",
    "audit:read": "Read the audit decisions of the projects you choose",
    "agents:read": "Read the agent manifests of the projects you choose",
    "projects:read": "List the projects you choose and their organizations",
}
# ``openapi_extra`` keys on a route. A route accepts an OAuth token only when
# it declares the scope that covers it (default-deny), and the token's
# ``projects`` claim must name the route's ``project_id`` unless the route is
# tagged as having none -- the two org routes a client uses to find one.
OAUTH_SCOPE_KEY = "x-oauth-scope"
OAUTH_NO_PROJECT = "x-oauth-no-project"
# Where the authorization server's endpoints are mounted, and advertised.
OAUTH_PREFIX = "/v1/oauth"
