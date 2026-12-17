"""The SSO exchange: the auth service's hand-off token in, a Hexgate user out.

auth runs the OIDC sign-in and says who signed in; this module decides
whether they get in and as whom, in this order, each refusal writing no
user, link or membership:

1. the token is auth's, for this API, unexpired and complete;
2. its id is accepted once (committed first, so a refused exchange still
   spends its token);
3. it names a connection whose issuer is the token's IdP;
4. admission: the email's domain is one this connection verified, so one
   company's IdP never signs in another company's users;
5. a returning identity, keyed by (IdP issuer, IdP subject), is that user;
6. a new identity links to the user holding its email only when the IdP
   says the email is verified, else a user is created;
7. only a new link adds a membership, and never back for a removed member.
"""

from __future__ import annotations

import logging
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import jwt
from fastapi_users.exceptions import UserAlreadyExists
from fastapi_users.db import SQLAlchemyUserDatabase
from sqlalchemy import delete
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_MEMBER
from hexgate_api.core.mailer import _redact_email
from hexgate_api.features.sso.domains import admits, email_domain
from hexgate_api.features.sso.jwks import JwksCache, KeyNotFound
from hexgate_api.models import (
    OAuthAccount,
    OrganizationMember,
    OrganizationMemberRemoval,
    SsoConnection,
    SsoHandoffJti,
    User,
    utcnow,
)
from hexgate_api.settings import get_settings

_log = logging.getLogger(__name__)

AUDIENCE = "hexgate-platform-api:sso"
LEEWAY_SECONDS = 30
_STR_CLAIMS = ("jti", "provider_id", "idp_iss", "idp_sub", "email")
_REQUIRED = ["iss", "aud", "exp", "iat", *_STR_CLAIMS, "email_verified"]


class ExchangeRefused(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Handoff:
    jti: str
    expires_at: datetime
    provider_id: str
    idp_iss: str
    idp_sub: str
    email: str
    email_verified: bool


async def exchange(session: AsyncSession, jwks: JwksCache, token: str) -> User:
    """The user this hand-off token signs in; raises ``ExchangeRefused``."""
    handoff = await verify_token(jwks, token)
    await _spend(session, handoff)
    conn = await _connection(session, handoff)
    domain = email_domain(handoff.email)
    if domain is None or not await admits(session, conn, domain):
        raise ExchangeRefused("sso_domain_not_allowed")
    # Plain values: a rollback before the retry expires the ORM row.
    org_id, oauth_name = conn.org_id, f"sso:{conn.issuer_key}"
    # Two tabs exchanging for one new user race on the email, the link or the
    # membership; the loser finds what the winner wrote on its second pass.
    try:
        return await _sign_in(session, handoff, org_id, oauth_name)
    except (IntegrityError, UserAlreadyExists):
        await session.rollback()
    return await _sign_in(session, handoff, org_id, oauth_name)


async def verify_token(jwks: JwksCache, token: str) -> Handoff:
    try:
        kid = jwt.get_unverified_header(token).get("kid")
        if not isinstance(kid, str):
            raise ExchangeRefused("sso_invalid_token")
        key = await jwks.key(kid)
        claims = jwt.decode(
            token,
            key,
            algorithms=["EdDSA"],
            audience=AUDIENCE,
            issuer=get_settings().auth_issuer,
            leeway=LEEWAY_SECONDS,
            options={"require": _REQUIRED},
        )
    except (jwt.PyJWTError, KeyNotFound):
        raise ExchangeRefused("sso_invalid_token") from None
    if not all(isinstance(claims[name], str) and claims[name] for name in _STR_CLAIMS):
        raise ExchangeRefused("sso_invalid_token")
    if not isinstance(claims["email_verified"], bool):
        raise ExchangeRefused("sso_invalid_token")
    expires_at = datetime.fromtimestamp(claims["exp"], timezone.utc)
    return Handoff(
        jti=claims["jti"],
        expires_at=expires_at + timedelta(seconds=LEEWAY_SECONDS),
        provider_id=claims["provider_id"],
        idp_iss=claims["idp_iss"],
        idp_sub=claims["idp_sub"],
        email=claims["email"].lower(),
        email_verified=claims["email_verified"],
    )


async def _spend(session: AsyncSession, handoff: Handoff) -> None:
    """Accept the token's id once, across processes; prune expired ids."""
    await session.exec(
        delete(SsoHandoffJti).where(col(SsoHandoffJti.expires_at) < utcnow())
    )
    session.add(SsoHandoffJti(jti=handoff.jti, expires_at=handoff.expires_at))
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise ExchangeRefused("sso_invalid_token") from None


async def _connection(session: AsyncSession, handoff: Handoff) -> SsoConnection:
    conn = (
        await session.exec(
            select(SsoConnection).where(
                SsoConnection.provider_id == handoff.provider_id
            )
        )
    ).first()
    if conn is None or conn.issuer != handoff.idp_iss:
        raise ExchangeRefused("sso_invalid_token")
    return conn


async def _sign_in(
    session: AsyncSession, handoff: Handoff, org_id: str, oauth_name: str
) -> User:
    user_db = SQLAlchemyUserDatabase(session, User, OAuthAccount)
    user = await user_db.get_by_oauth_account(oauth_name, handoff.idp_sub)
    if user is not None:
        # A returning identity: membership stays as the org left it.
        _require_active(user)
        return user
    user = await _link_target(user_db, handoff)
    session.add(
        OAuthAccount(
            user_id=user.id,
            oauth_name=oauth_name,
            account_id=handoff.idp_sub,
            account_email=handoff.email,
            # platform-api never holds the IdP's tokens.
            access_token="",
        )
    )
    await _join(session, org_id, user.id)
    await session.commit()
    return user


async def _link_target(user_db: SQLAlchemyUserDatabase, handoff: Handoff) -> User:
    """The user a new identity links to: the one with its email, else a new one."""
    user = await user_db.get_by_email(handoff.email)
    if user is not None:
        # An IdP that lets users edit their own email would otherwise let
        # anyone in the company take over a colleague's (or the owner's) account.
        if not handoff.email_verified:
            raise ExchangeRefused("sso_link_needs_verified_email")
        _require_active(user)
        return user
    if not handoff.email_verified:
        _log.info(
            "sso: creating %s with an email its IdP did not verify",
            _redact_email(handoff.email),
        )
    return await _create_user(user_db, handoff.email)


async def _create_user(user_db: SQLAlchemyUserDatabase, email: str) -> User:
    """Through UserManager, so the user gets a personal org like any other.

    Commits the user before the link: UserManager commits on its own.
    """
    from hexgate_api.features.auth.service import UserCreate, UserManager

    return await UserManager(user_db).create(
        # No one knows this password: the user signs in through the IdP.
        UserCreate(email=email, password=secrets.token_urlsafe(32), is_verified=True),
        safe=False,
    )


def _require_active(user: User) -> None:
    if not user.is_active:
        raise ExchangeRefused("sso_user_inactive")


async def _join(session: AsyncSession, org_id: str, user_id: str) -> None:
    """Add a member, unless they are one or were removed from the org."""
    member = await session.exec(
        select(OrganizationMember.id).where(
            OrganizationMember.org_id == org_id, OrganizationMember.user_id == user_id
        )
    )
    if member.first() is not None:
        return
    if await session.get(OrganizationMemberRemoval, (org_id, user_id)) is not None:
        return
    session.add(OrganizationMember(user_id=user_id, org_id=org_id, role=ROLE_MEMBER))
