"""An org's SSO connection: platform-api's row and auth's provider, kept in step.

The two live in two databases, so a write changes platform-api's row first,
calls auth last, and commits only once auth has accepted. If that commit
fails on an update, auth is ahead until the owner's next PUT overwrites it
(auth's PUT is idempotent). On a create the next PUT would make a new
provider id, so the provider auth just stored is deleted again.
"""

from __future__ import annotations

import hashlib
import logging
import secrets

from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.features.sso.auth_client import (
    AuthClient,
    AuthSecretRequired,
    AuthUnavailable,
    ProviderConfig,
)
from hexgate_api.features.sso.discovery import discover
from hexgate_api.features.sso.domains import (
    MAX_DOMAINS,
    TooManyDomains,
    delete_domains,
    list_domains,
    normalise_all,
    replace_domains,
    txt_name,
    txt_value,
)
from hexgate_api.models import SsoConnection, SsoDomain, utcnow
from hexgate_api.schemas import SsoConnectionPut, SsoConnectionRead, SsoDomainRead
from hexgate_api.settings import get_settings

_log = logging.getLogger(__name__)

# The scopes auth requests; the owner's IdP app must allow them.
SCOPES = ["openid", "email", "profile"]


class SecretRequired(Exception):
    """A PUT that needs the client secret came without one."""


def new_provider_id() -> str:
    # Random, so neither the redirect URI nor a sign-in names the org.
    return "sso_" + secrets.token_urlsafe(9)  # 9 bytes are 12 url-safe chars


def issuer_key(issuer: str) -> str:
    return hashlib.sha256(issuer.encode()).hexdigest()[:16]


def auth_domain(provider_id: str) -> str:
    """The ``domain`` auth's provider row requires.

    Better Auth uses it only to pick a provider by email, which auth's
    allowlist closes (every sign-in names its provider), and platform-api
    keeps the real domains itself. So a name that can be no one's domain.
    """
    return f"{provider_id}.sso.invalid"


def redirect_uri(provider_id: str) -> str:
    return f"{get_settings().auth_issuer}/sso/callback/{provider_id}"


async def find_connection(session: AsyncSession, org_id: str) -> SsoConnection | None:
    return (
        await session.exec(select(SsoConnection).where(SsoConnection.org_id == org_id))
    ).first()


async def read_connection(
    session: AsyncSession, conn: SsoConnection, *, needs_secret: bool
) -> SsoConnectionRead:
    domains = await list_domains(session, conn.id)
    return SsoConnectionRead(
        protocol=conn.protocol,
        issuer=conn.issuer,
        client_id=conn.client_id,
        redirect_uri=redirect_uri(conn.provider_id),
        scopes=SCOPES,
        enforced=conn.enforced,
        break_glass_user_id=conn.break_glass_user_id,
        needs_secret=needs_secret,
        domains=[_read_domain(row) for row in domains],
    )


def _read_domain(row: SsoDomain) -> SsoDomainRead:
    return SsoDomainRead(
        domain=row.domain,
        txt_name=txt_name(row.domain),
        txt_value=txt_value(row.verification_token),
        verified_at=row.verified_at,
    )


async def put_connection(
    session: AsyncSession,
    org_id: str,
    body: SsoConnectionPut,
    actor_id: str,
    auth: AuthClient,
) -> SsoConnection:
    """Create or replace the org's connection.

    Raises ``TooManyDomains``, ``SecretRequired``, ``DomainNotAllowed``, ``DomainTaken``, the
    discovery errors, or ``AuthUnavailable``; on any of them nothing is
    committed, the domain rows included.
    """
    if len(body.domains) > MAX_DOMAINS:
        raise TooManyDomains
    conn = await find_connection(session, org_id)
    new_client = (
        conn is None or conn.issuer != body.issuer or conn.client_id != body.client_id
    )
    # Never let auth reuse a stored secret for another client. auth refuses
    # that too, and also when only the token endpoint moved.
    if new_client and body.client_secret is None:
        raise SecretRequired
    domains = normalise_all(body.domains)
    endpoints = await discover(body.issuer)
    created = conn is None
    if conn is None:
        conn = SsoConnection(
            org_id=org_id,
            provider_id=new_provider_id(),
            protocol="oidc",
            created_by_user_id=actor_id,
        )
    conn.issuer = body.issuer
    conn.issuer_key = issuer_key(body.issuer)
    conn.client_id = body.client_id
    conn.updated_at = utcnow()
    conn.updated_by_user_id = actor_id
    session.add(conn)
    await session.flush()
    await replace_domains(session, conn, domains, actor_id)
    try:
        await auth.put_provider(
            conn.provider_id,
            ProviderConfig(
                issuer=body.issuer,
                clientId=body.client_id,
                clientSecret=body.client_secret,
                authorizationEndpoint=endpoints.authorization,
                tokenEndpoint=endpoints.token,
                jwksEndpoint=endpoints.jwks,
                domain=auth_domain(conn.provider_id),
            ),
        )
    except AuthSecretRequired as exc:
        raise SecretRequired from exc
    try:
        await session.commit()
    except Exception:
        if created:
            await _forget_provider(auth, conn.provider_id)
        raise
    return conn


async def _forget_provider(auth: AuthClient, provider_id: str) -> None:
    """Delete a provider no committed row names; logged if auth is down."""
    try:
        await auth.delete_provider(provider_id)
    except AuthUnavailable:
        _log.error("auth provider %s is orphaned: delete it by hand", provider_id)


async def delete_connection(
    session: AsyncSession, conn: SsoConnection, auth: AuthClient
) -> None:
    """auth first, so a failure there keeps the row and the owner can retry."""
    await auth.delete_provider(conn.provider_id)
    await delete_domains(session, conn.id)
    await session.delete(conn)
    await session.commit()
