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
    AuthProviderRefused,
    AuthSecretRequired,
    AuthUnavailable,
    OidcProviderConfig,
    ProviderConfig,
    SamlProviderConfig,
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
from hexgate_api.features.sso.saml import (
    SamlMetadataError,
    acs_url,
    fetch_metadata,
    parse_metadata,
    sp_entity_id,
)
from hexgate_api.models import SsoConnection, SsoDomain, utcnow
from hexgate_api.schemas import (
    SsoConnectionPut,
    SsoConnectionRead,
    SsoDomainRead,
    SsoSamlConnectionPut,
)
from hexgate_api.settings import get_settings

_log = logging.getLogger(__name__)

# The scopes auth requests from an OIDC IdP; the owner's IdP app must allow them.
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
    saml = conn.protocol == "saml"
    domains = await list_domains(session, conn.id)
    return SsoConnectionRead(
        protocol=conn.protocol,
        issuer=conn.issuer,
        client_id=conn.client_id,
        redirect_uri=(acs_url if saml else redirect_uri)(conn.provider_id),
        scopes=[] if saml else SCOPES,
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
    body: SsoConnectionPut | SsoSamlConnectionPut,
    actor_id: str,
    auth: AuthClient,
) -> SsoConnection:
    """Create or replace the org's connection.

    Raises ``TooManyDomains``, ``SecretRequired``, ``DomainNotAllowed``,
    ``DomainTaken``, ``SamlMetadataError``, the discovery errors, or
    ``AuthUnavailable``; on any of them nothing is committed, the domain rows
    included.
    """
    if len(body.domains) > MAX_DOMAINS:
        raise TooManyDomains
    conn = await find_connection(session, org_id)
    domains = normalise_all(body.domains)
    provider_id = new_provider_id() if conn is None else conn.provider_id
    if isinstance(body, SsoConnectionPut):
        _require_secret(conn, body)
        client_id = body.client_id
        config = await _oidc_config(provider_id, body)
    else:
        client_id = sp_entity_id(provider_id)
        config = await _saml_config(provider_id, body)
    created = conn is None
    if conn is None:
        conn = SsoConnection(
            org_id=org_id, provider_id=provider_id, created_by_user_id=actor_id
        )
    conn.protocol = body.protocol
    conn.issuer = config.issuer
    conn.issuer_key = issuer_key(config.issuer)
    conn.client_id = client_id
    conn.updated_at = utcnow()
    conn.updated_by_user_id = actor_id
    session.add(conn)
    await session.flush()
    await replace_domains(session, conn, domains, actor_id)
    await _put_provider(auth, provider_id, config)
    try:
        await session.commit()
    except Exception:
        if created:
            await _forget_provider(auth, conn.provider_id)
        raise
    return conn


def _require_secret(conn: SsoConnection | None, body: SsoConnectionPut) -> None:
    """Never let auth reuse a stored secret for another client. auth refuses
    that too, and also when only the token endpoint moved."""
    same_client = (
        conn is not None
        and conn.protocol == "oidc"
        and conn.issuer == body.issuer
        and conn.client_id == body.client_id
    )
    if not same_client and body.client_secret is None:
        raise SecretRequired


async def _oidc_config(provider_id: str, body: SsoConnectionPut) -> OidcProviderConfig:
    endpoints = await discover(body.issuer)
    return OidcProviderConfig(
        issuer=body.issuer,
        clientId=body.client_id,
        clientSecret=body.client_secret,
        authorizationEndpoint=endpoints.authorization,
        tokenEndpoint=endpoints.token,
        jwksEndpoint=endpoints.jwks,
        domain=auth_domain(provider_id),
    )


async def _saml_config(
    provider_id: str, body: SsoSamlConnectionPut
) -> SamlProviderConfig:
    xml = body.metadata_xml or await fetch_metadata(body.metadata_url)
    idp = parse_metadata(xml)
    return SamlProviderConfig(
        issuer=idp.entity_id,
        entryPoint=idp.sign_in_url,
        certificates=idp.certificates,
        domain=auth_domain(provider_id),
    )


async def _put_provider(
    auth: AuthClient, provider_id: str, config: ProviderConfig
) -> None:
    try:
        await auth.put_provider(provider_id, config)
    except AuthSecretRequired as exc:
        raise SecretRequired from exc
    except AuthProviderRefused as exc:
        if isinstance(config, OidcProviderConfig):
            # This side's bug: nothing the owner typed reaches auth unchecked.
            _log.error("auth refused the OIDC provider %s", provider_id)
            raise AuthUnavailable from exc
        # The metadata passed parse_metadata, but Node reads URLs and
        # certificates its own way: still the document, not an outage.
        raise SamlMetadataError(
            "the sign-in service refused this identity provider's metadata"
        ) from exc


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
