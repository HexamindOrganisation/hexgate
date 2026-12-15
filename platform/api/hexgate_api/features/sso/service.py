"""An org's SSO connection: platform-api's row and auth's provider, kept in step.

The two live in two databases, so a write changes platform-api's row first,
calls auth last, and commits only once auth has accepted. A commit that fails
after that leaves auth ahead; the owner's next PUT overwrites it, since auth's
PUT is idempotent.
"""

from __future__ import annotations

import hashlib
import secrets

from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.features.sso.auth_client import (
    AuthClient,
    AuthSecretRequired,
    ProviderConfig,
)
from hexgate_api.features.sso.discovery import discover
from hexgate_api.models import SsoConnection, utcnow
from hexgate_api.schemas import SsoConnectionPut, SsoConnectionRead
from hexgate_api.settings import get_settings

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


def read_connection(conn: SsoConnection, *, needs_secret: bool) -> SsoConnectionRead:
    return SsoConnectionRead(
        protocol=conn.protocol,
        issuer=conn.issuer,
        client_id=conn.client_id,
        redirect_uri=redirect_uri(conn.provider_id),
        scopes=SCOPES,
        enforced=conn.enforced,
        break_glass_user_id=conn.break_glass_user_id,
        needs_secret=needs_secret,
        domains=[],
    )


async def put_connection(
    session: AsyncSession,
    org_id: str,
    body: SsoConnectionPut,
    actor_id: str,
    auth: AuthClient,
) -> SsoConnection:
    """Create or replace the org's connection.

    Raises ``SecretRequired``, the discovery errors, or ``AuthUnavailable``;
    on any of them nothing is committed.
    """
    conn = await find_connection(session, org_id)
    new_client = (
        conn is None or conn.issuer != body.issuer or conn.client_id != body.client_id
    )
    # Never let auth reuse a stored secret for another client. auth refuses
    # that too, and also when only the token endpoint moved.
    if new_client and body.client_secret is None:
        raise SecretRequired
    endpoints = await discover(body.issuer)
    if conn is None:
        conn = SsoConnection(
            org_id=org_id,
            provider_id=new_provider_id(),
            protocol="oidc",
            issuer=body.issuer,
            issuer_key=issuer_key(body.issuer),
            client_id=body.client_id,
            created_by_user_id=actor_id,
        )
    conn.issuer = body.issuer
    conn.issuer_key = issuer_key(body.issuer)
    conn.client_id = body.client_id
    conn.updated_at = utcnow()
    conn.updated_by_user_id = actor_id
    session.add(conn)
    await session.flush()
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
    await session.commit()
    return conn


async def delete_connection(
    session: AsyncSession, conn: SsoConnection, auth: AuthClient
) -> None:
    """auth first, so a failure there keeps the row and the owner can retry."""
    await auth.delete_provider(conn.provider_id)
    await session.delete(conn)
    await session.commit()
