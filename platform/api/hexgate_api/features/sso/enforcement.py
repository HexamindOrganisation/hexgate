"""Who must sign in through their company's IdP, and the owner's switch for it.

Two groups on a connection's verified domains must: users an SSO sign-in has
linked, always (else disabling them at the IdP would leave their password,
its reset and Google as ways in), and, once the connection is enforced, every
other user of those domains. One owner, the break-glass user, is exempt so a
broken IdP cannot lock the org out.

No one on a verified domain, linked or not, may change their email either:
that would take the account, and the record of its removal from an org, off
the address the IdP knows.

Nothing is required while SSO is off: there would be no other way in.
"""

from __future__ import annotations

from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_OWNER, SSO_ACCOUNT_PREFIX
from hexgate_api.features.members.service import find_member
from hexgate_api.features.sso.domains import email_domain, route
from hexgate_api.models import SsoConnection, User, utcnow
from hexgate_api.schemas import SsoConnectionPatch
from hexgate_api.settings import get_settings


class BreakGlassRequired(Exception):
    """Enforcement needs an owner who can still sign in without the IdP."""


class BreakGlassNotOwner(Exception):
    """The break-glass user is not an owner of the org."""


async def required_provider(
    session: AsyncSession, email: str, user: User | None
) -> str | None:
    """The provider this email must sign in with, or None if any login will do.

    ``user`` is the account holding the email, None when there is none yet.
    On a domain that does not enforce SSO, the answer tells an SSO user from
    everyone else: give it only to a caller who has proven who they are.
    """
    return await _provider(session, email, user, everyone=_sso_linked(user))


async def enforcing_provider(
    session: AsyncSession, email: str, user: User | None
) -> str | None:
    """The provider the email's whole domain must use, or None when no
    connection enforces it. The same for every address but the break-glass
    owner's, so it tells no one which of them have an account."""
    return await _provider(session, email, user, everyone=False)


async def domain_provider(session: AsyncSession, user: User) -> str | None:
    """The provider of the user's verified domain, enforced or not and linked
    or not; None for the break-glass owner."""
    return await _provider(session, user.email, user, everyone=True)


async def _provider(
    session: AsyncSession, email: str, user: User | None, *, everyone: bool
) -> str | None:
    """The email's provider; ``everyone``, even if its domain is not enforced."""
    if not get_settings().sso_enabled:
        return None
    domain = email_domain(email)
    conn = None if domain is None else await route(session, domain)
    if conn is None or not (conn.enforced or everyone):
        return None
    if user is not None and await _is_break_glass(session, conn, user.id):
        return None
    return conn.provider_id


def _sso_linked(user: User | None) -> bool:
    return user is not None and any(
        account.oauth_name.startswith(SSO_ACCOUNT_PREFIX)
        for account in user.oauth_accounts
    )


async def _is_break_glass(
    session: AsyncSession, conn: SsoConnection, user_id: str
) -> bool:
    """Read at each login, so a demoted or removed owner loses the exemption."""
    return conn.break_glass_user_id == user_id and await _is_owner(
        session, conn.org_id, user_id
    )


async def _is_owner(session: AsyncSession, org_id: str, user_id: str) -> bool:
    member = await find_member(session, org_id=org_id, user_id=user_id)
    return member is not None and member.role == ROLE_OWNER


async def set_enforcement(
    session: AsyncSession, conn: SsoConnection, body: SsoConnectionPatch, actor_id: str
) -> None:
    """Apply the fields the body carries; clearing the break-glass user also
    ends enforcement.

    Deleting that user's account nulls the column and does not: enforcement
    then stays on with no one exempt, until an owner decides here.

    Raises ``BreakGlassRequired`` or ``BreakGlassNotOwner``, with nothing changed.
    """
    chosen = "break_glass_user_id" in body.model_fields_set
    break_glass = body.break_glass_user_id if chosen else conn.break_glass_user_id
    enforced = conn.enforced if body.enforced is None else body.enforced
    if body.enforced and break_glass is None:
        raise BreakGlassRequired
    # Also when only turning enforcement on: the stored user may since have
    # been demoted.
    if break_glass is not None and (chosen or body.enforced):
        if not await _is_owner(session, conn.org_id, break_glass):
            raise BreakGlassNotOwner
    if chosen and break_glass is None:
        enforced = False
    conn.break_glass_user_id = break_glass
    conn.enforced = enforced
    conn.updated_at = utcnow()
    conn.updated_by_user_id = actor_id
    session.add(conn)
    await session.commit()
