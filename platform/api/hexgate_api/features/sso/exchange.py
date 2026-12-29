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
5. a returning identity, keyed by (IdP issuer, IdP subject), is that user,
   if the email of its last sign-in is this connection's too;
6. a new identity links to the user holding its email only when the IdP
   says the email is verified, and ends every earlier way to sign in to
   it; with no such user, one is created;
7. every sign-in joins the connection's org, unless the user was removed
   from it. A new user, its link and this membership commit together.
"""

from __future__ import annotations

import logging
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import jwt
from pydantic import ValidationError
from fastapi_users.exceptions import UserAlreadyExists
from fastapi_users.db import SQLAlchemyUserDatabase
from sqlalchemy import delete, update
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_MEMBER, SSO_ACCOUNT_PREFIX
from hexgate_api.core.mailer import _redact_email
from hexgate_api.features.members.service import join_unless_removed
from hexgate_api.features.oauth.grants import revoke_user_logins
from hexgate_api.features.orgs.service import ensure_personal_default_org
from hexgate_api.features.sso.domains import admits
from hexgate_api.features.sso.jwks import JwksCache, KeyNotFound
from hexgate_api.models import (
    OAuthAccount,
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


class _UserChanged(Exception):
    """Since the user was read, their email moved, or a link was added or deleted."""


# What a concurrent request can cause; one more pass reads what it wrote.
_RACES = (IntegrityError, UserAlreadyExists, _UserChanged)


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
    if not await admits(session, handoff.provider_id, handoff.email):
        raise ExchangeRefused("sso_domain_not_allowed")
    # Plain values: a rollback before the retry expires the ORM row.
    org_id, oauth_name = conn.org_id, SSO_ACCOUNT_PREFIX + conn.issuer_key
    # Two tabs exchanging for one identity's first sign-in race on the email, the link or the
    # membership; the loser finds what the winner wrote on its second pass.
    try:
        user, created = await _sign_in(session, handoff, org_id, oauth_name)
    except _RACES:
        await session.rollback()
        try:
            user, created = await _sign_in(session, handoff, org_id, oauth_name)
        except _RACES:
            # Not a race any more: an email the user table normalises to another
            # user's (an IDN domain in punycode) collides on every attempt.
            await session.rollback()
            raise ExchangeRefused("sso_invalid_token") from None
    await _ensure_personal_org(session, user, created=created)
    return user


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
    return _handoff(claims)


def _handoff(claims: dict) -> Handoff:
    """The claims the exchange reads, each of the type it reads it as."""
    well_typed = all(
        isinstance(claims[name], str) and claims[name] for name in _STR_CLAIMS
    ) and isinstance(claims["email_verified"], bool)
    if not well_typed:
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
) -> tuple[User, bool]:
    """The user, and whether this sign-in created them; all in one commit."""
    user_db = SQLAlchemyUserDatabase(session, User, OAuthAccount)
    created = False
    user = await user_db.get_by_oauth_account(oauth_name, handoff.idp_sub)
    if user is not None:
        link = await _check_link(session, handoff, oauth_name, user)
        _active(user)
        # Kept current, so a company that renames its domain can drop the old
        # one. By statement: a reset may have deleted the link by now.
        await session.exec(
            update(OAuthAccount)
            .where(col(OAuthAccount.id) == link.id)
            .values(account_email=handoff.email)
        )
    else:
        user = await _existing_user(user_db, handoff, oauth_name)
        if user is None:
            user = await _create_user(user_db, handoff)
            created = True
        else:
            await _reset_sign_ins(user_db, _active(user))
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
    # A returning user too: their connection may have moved to another org.
    await join_unless_removed(
        session, org_id=org_id, user=user, email=handoff.email, role=ROLE_MEMBER
    )
    await session.commit()
    return user, created


async def _check_link(
    session: AsyncSession, handoff: Handoff, oauth_name: str, user: User
) -> OAuthAccount:
    """The identity's link to the user; refuses a token pairing one company's
    identity with another's connection.

    An org owner chooses their IdP's subjects and can name any issuer on their
    connection, so issuer and subject alone must not reach another org's user.
    """
    link = next(
        (
            account
            for account in user.oauth_accounts
            if (account.oauth_name, account.account_id) == (oauth_name, handoff.idp_sub)
        ),
        None,
    )
    if link is None:  # a reset deleted it just after it found the user
        raise _UserChanged
    if not await admits(session, handoff.provider_id, link.account_email):
        _log.warning(
            "sso: refused user %s through connection %s, not their company's",
            user.id,
            handoff.provider_id,
        )
        raise ExchangeRefused("sso_invalid_token")
    return link


def _active(user: User) -> User:
    if not user.is_active:
        raise ExchangeRefused("sso_user_inactive")
    return user


async def _existing_user(
    user_db: SQLAlchemyUserDatabase, handoff: Handoff, oauth_name: str
) -> User | None:
    """The user holding the new identity's email, its row locked until the link
    commits; None when there is none."""
    user = await user_db.get_by_email(handoff.email)
    if user is None:
        return None
    # An IdP that lets users edit their own email would otherwise let anyone
    # in the company take over a colleague's (or the owner's) account.
    if not handoff.email_verified:
        raise ExchangeRefused("sso_link_needs_verified_email")
    # Locked: a squatter changing the email at this moment would otherwise keep
    # the account, link and membership included. key_share: a plain FOR UPDATE
    # also blocks the foreign key check of an MCP login being issued, which
    # holds the code row the reset updates next, a deadlock.
    await user_db.session.refresh(user, with_for_update={"key_share": True})
    # Linked already: the other tab won. A second reset would end its session.
    linked = any(
        (account.oauth_name, account.account_id) == (oauth_name, handoff.idp_sub)
        for account in user.oauth_accounts
    )
    if linked or user.email.lower() != handoff.email:
        raise _UserChanged
    return user


async def _reset_sign_ins(user_db: SQLAlchemyUserDatabase, user: User) -> None:
    """End every earlier way to sign in to an account the IdP's user takes over.

    Anyone can register an address, or move their account to it, and stay
    signed in. Without this they would share the account, and the org
    membership, with the person the IdP just vouched for. ``is_verified`` does
    not tell the two apart: the owner may have clicked the verification mail a
    squatter asked for. So a legitimate user is signed out once too.

    API keys stay: they reach only projects the account already had, never the
    org being joined. Committed with the link, so neither exists without the
    other.
    """
    from hexgate_api.features.auth.service import UserManager

    password = secrets.token_urlsafe(32)
    user.hashed_password = UserManager(user_db).password_helper.hash(password)
    # A Google account linked before an email change, or a colleague's IdP
    # identity that claimed this address, still signs in as this user.
    user.oauth_accounts.clear()
    user.is_verified = True
    user.session_epoch += 1
    await revoke_user_logins(user_db.session, user.id)
    _log.info("sso: reset the sign-ins of user %s, linked to a new identity", user.id)


async def _create_user(user_db: SQLAlchemyUserDatabase, handoff: Handoff) -> User:
    """What ``UserManager.create`` does, except that it commits the user alone.

    Left uncommitted for the link: a user without one could be claimed by the
    address's owner before this identity adds its link, and is refused for
    good when the IdP does not say the email is verified.
    """
    from hexgate_api.features.auth.service import UserCreate, UserManager

    if not handoff.email_verified:
        _log.info(
            "sso: creating %s with an email its IdP did not verify",
            _redact_email(handoff.email),
        )
    # No one knows this password: the user signs in through the IdP.
    password = secrets.token_urlsafe(32)
    try:
        user_create = UserCreate(email=handoff.email, password=password)
    except ValidationError:
        # An address the IdP accepts but the user table does not (a..b@corp.com).
        raise ExchangeRefused("sso_invalid_token") from None
    if await user_db.get_by_email(user_create.email) is not None:
        raise UserAlreadyExists
    user = User(
        email=user_create.email,
        hashed_password=UserManager(user_db).password_helper.hash(password),
        is_verified=handoff.email_verified,
    )
    user_db.session.add(user)
    await user_db.session.flush()
    return user


async def _ensure_personal_org(
    session: AsyncSession, user: User, *, created: bool
) -> None:
    """The org every user owns, once the sign-in is committed.

    On every sign-in, so one that failed here heals at the next.
    """
    from hexgate_api.features.auth.service import UserManager

    # Detached: a rollback or reload would give this session the epoch of a
    # reset that has ended it since.
    session.expunge(user)
    # Locked: two tabs would otherwise each create one.
    await session.exec(
        select(User.id).where(col(User.id) == user.id).with_for_update(key_share=True)
    )
    try:
        if created:
            user_db = SQLAlchemyUserDatabase(session, User, OAuthAccount)
            await UserManager(user_db).on_after_register(user)
        else:
            await ensure_personal_default_org(session, user)
    except IntegrityError:
        # Someone else's new org took the slug. The user is in all the same.
        await session.rollback()
        _log.warning("sso: no personal org for user %s until next sign-in", user.id)
