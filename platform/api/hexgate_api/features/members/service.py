"""Org membership persistence + the role-rank rules shared with invitations.

The "at least one owner" invariant and the at-or-below role-escalation rule
live here so every caller (PATCH member role, accept invite) respects them.

Removing a member also revokes the API keys they own and ends the AI clients'
logins that reach the org (:func:`remove_member`): keys never expire and a
login lasts months, so otherwise a leaver's credentials outlive their access.
It also records the removal, so a later SSO sign-in never adds them back, and
revokes the invitations they have not used, so an old mail does not either.
"""

from dataclasses import dataclass
from typing import Literal

from sqlalchemy import ColumnElement, and_, delete, or_, update
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ALL_ROLES, ROLE_ADMIN, ROLE_MEMBER, ROLE_OWNER
from hexgate_api.features.oauth.grants import end_org_logins
from hexgate_api.features.tokens.service import revoke_owned_keys
from hexgate_api.models import (
    Invitation,
    OrganizationMember,
    OrganizationMemberRemoval,
    SsoConnection,
    User,
    utcnow,
)
from hexgate_api.settings import get_settings


async def emails_for_user_ids(
    session: AsyncSession, user_ids: set[str]
) -> dict[str, str]:
    """Map user id -> email for the given ids in one query. Ids with no live
    User row are omitted so callers fall back to the id.

    Lives here rather than in bans: three slices now resolve actor ids.
    """
    ids = {uid for uid in user_ids if uid}
    if not ids:
        return {}
    rows = await session.exec(select(User.id, User.email).where(User.id.in_(ids)))  # type: ignore[attr-defined]
    return {uid: email for uid, email in rows.all()}


async def find_member(
    session: AsyncSession,
    *,
    org_id: str,
    user_id: str,
    lock: Literal["share", "update"] | None = None,
) -> OrganizationMember | None:
    """Return the OrganizationMember row for (org, user), or None.

    ``lock`` holds the row until the transaction ends (a no-op on SQLite) and
    re-reads it, even if this session has loaded it before.
    """
    stmt = select(OrganizationMember).where(
        OrganizationMember.org_id == org_id,
        OrganizationMember.user_id == user_id,
    )
    if lock is not None:
        stmt = stmt.with_for_update(read=lock == "share").execution_options(
            populate_existing=True
        )
    return (await session.exec(stmt)).first()


async def list_org_members(
    session: AsyncSession, org_id: str
) -> list[tuple[OrganizationMember, User]]:
    """Return (membership, user) tuples for an org's members."""
    stmt = (
        select(OrganizationMember, User)
        .join(User, User.id == OrganizationMember.user_id)
        .where(OrganizationMember.org_id == org_id)
        .order_by(OrganizationMember.created_at)  # type: ignore[attr-defined]
    )
    return [(m, u) for m, u in (await session.exec(stmt)).all()]


async def _count_owners(session: AsyncSession, org_id: str) -> int:
    """How many ROLE_OWNER members an org currently has."""
    stmt = select(OrganizationMember).where(
        OrganizationMember.org_id == org_id,
        OrganizationMember.role == ROLE_OWNER,
    )
    return len((await session.exec(stmt)).all())


class LastOwnerError(Exception):
    """Raised when an action would leave an org with zero owners.

    Service-layer business-rule signal — routes translate to HTTP 409.
    """


class BreakGlassInUseError(Exception):
    """Raised when an action would leave the org's SSO connection naming a
    break-glass user who is no longer an owner, so no one could sign in when
    the IdP is down. An owner names another one, or clears it, first.
    """


async def _refuse_owner_loss(
    session: AsyncSession, member: OrganizationMember, action: str
) -> None:
    """The guards on an owner ceasing to be one, by removal or demotion.

    Raises :class:`LastOwnerError` or :class:`BreakGlassInUseError`.
    """
    if await _count_owners(session, member.org_id) <= 1:
        raise LastOwnerError(
            f"cannot {action} the last owner; promote another member to owner first"
        )
    # With SSO off, the route that would name another one answers 404.
    if not get_settings().sso_enabled:
        return
    row = await session.exec(
        select(SsoConnection.id).where(
            SsoConnection.org_id == member.org_id,
            SsoConnection.break_glass_user_id == member.user_id,
        )
    )
    if row.first() is not None:
        raise BreakGlassInUseError


@dataclass(frozen=True)
class MemberRemoval:
    """Whether the membership went, and how many of their keys and AI-client
    logins went with it.

    An object, so ``if result:`` is always truthy — test ``result.removed``.
    """

    removed: bool
    revoked_key_count: int
    ended_login_count: int


async def remove_member(
    session: AsyncSession, *, org_id: str, user_id: str, removed_by_user_id: str
) -> MemberRemoval:
    """Remove (user, org) membership, **revoke the API keys they own**, end
    their AI clients' logins that name a project of the org, and revoke their
    pending invitations to it.

    Refuses with :class:`LastOwnerError` if the removal would leave the org
    with zero owners, or :class:`BreakGlassInUseError` for the SSO
    connection's break-glass owner; ``removed=False`` when the membership
    didn't exist.

    Order and transaction scope are load-bearing: the guards run
    first, so a refused removal revokes nothing, and the sweeps stamp without
    committing so everything lands in one commit. Half an offboarding is worse
    than either outcome alone.

    The membership is locked before the sweeps, so a key mint or a consent
    under way either commits its key or code first, to be swept, or is refused
    (see ``resolve_mint_owner`` and ``issue_code``).
    """
    member = await find_member(session, org_id=org_id, user_id=user_id, lock="update")
    if member is None:
        return MemberRemoval(removed=False, revoked_key_count=0, ended_login_count=0)
    if member.role == ROLE_OWNER:
        await _refuse_owner_loss(session, member, "remove")
    revoked = await revoke_owned_keys(
        session,
        org_id=org_id,
        owner_user_id=user_id,
        revoked_by_user_id=removed_by_user_id,
    )
    ended = await end_org_logins(
        session, user_id=user_id, org_id=org_id, ended_by_user_id=removed_by_user_id
    )
    user = await session.get(User, user_id)
    assert user is not None  # FK guarantee
    email = user.email.lower()
    await _revoke_pending_invitations(
        session, org_id=org_id, email=email, revoked_by_user_id=removed_by_user_id
    )
    await session.delete(member)
    # merge: a user removed, re-invited and removed again keeps one row.
    await session.merge(
        OrganizationMemberRemoval(
            org_id=org_id,
            user_id=user_id,
            email=email,
            removed_by_user_id=removed_by_user_id,
        )
    )
    await session.commit()
    return MemberRemoval(
        removed=True, revoked_key_count=revoked, ended_login_count=ended
    )


async def _revoke_pending_invitations(
    session: AsyncSession, *, org_id: str, email: str, revoked_by_user_id: str
) -> None:
    """Someone invited who joined by SSO instead never used their invitation; it
    would let them back in after a removal. Does not commit."""
    await session.exec(
        update(Invitation)
        .where(
            col(Invitation.org_id) == org_id,
            col(Invitation.email) == email,
            col(Invitation.accepted_at).is_(None),
            col(Invitation.revoked_at).is_(None),
        )
        .values(revoked_at=utcnow(), revoked_by_user_id=revoked_by_user_id)
    )


def _removals_of(org_id: str, user: User, *emails: str) -> ColumnElement[bool]:
    """The org's removal rows about this person: by user, or by address, since
    a removed user who changes their email leaves it to a new account."""
    addresses = {email.lower() for email in (user.email, *emails)}
    return and_(
        col(OrganizationMemberRemoval.org_id) == org_id,
        or_(
            col(OrganizationMemberRemoval.user_id) == user.id,
            col(OrganizationMemberRemoval.email).in_(addresses),
        ),
    )


async def join_unless_removed(
    session: AsyncSession, *, org_id: str, user: User, email: str, role: str
) -> None:
    """Add a member, unless they are one or were removed from the org, as this
    user or under ``email``, the address the join is based on.

    For joins nobody in the org approved (an SSO sign-in), which must never
    undo a removal. Does not commit.
    """
    if await find_member(session, org_id=org_id, user_id=user.id) is not None:
        return
    removals = select(OrganizationMemberRemoval.user_id).where(
        _removals_of(org_id, user, email)
    )
    if (await session.exec(removals)).first() is not None:
        return
    session.add(OrganizationMember(user_id=user.id, org_id=org_id, role=role))


async def forget_removal(session: AsyncSession, *, org_id: str, user: User) -> None:
    """Re-admitted by someone in the org: later joins may add them again.

    Does not commit.
    """
    await session.exec(
        delete(OrganizationMemberRemoval).where(_removals_of(org_id, user))
    )


class RoleEscalationError(PermissionError):
    """Raised when a caller tries to set a member role above their own.

    Mirrors the :func:`_can_invite_role` rank check so the
    PATCH-member-role surface stays consistent with the invitation
    surface. Without this guard, an admin could PATCH their own
    membership row to ``{"role": "owner"}`` and seize the org —
    bypassing every other gate this layer enforces.
    """


# Role hierarchy as integers — higher is more privileged. Shared by
# :func:`_can_invite_role` and the accept-invite upgrade path so a
# refactor of one keeps both branches consistent.
_ROLE_RANK: dict[str, int] = {ROLE_MEMBER: 0, ROLE_ADMIN: 1, ROLE_OWNER: 2}


def _can_invite_role(inviter_role: str, target_role: str) -> bool:
    """True if a member with ``inviter_role`` can mint an invite for
    ``target_role``.

    Rule: at-or-below. Owners can invite anyone; admins can invite
    admin + member; members can't invite (the route layer rejects them
    upstream via require_org_admin). The rule stops privilege
    escalation by-design — admins can't mint owner invites and use them
    to promote themselves.
    """
    return _ROLE_RANK.get(inviter_role, -1) >= _ROLE_RANK.get(target_role, 99)


async def change_member_role(
    session: AsyncSession,
    *,
    org_id: str,
    user_id: str,
    new_role: str,
    caller_role: str,
    updated_by_user_id: str,
) -> OrganizationMember | None:
    """Update a member's role. Returns the updated row, or None when
    the membership doesn't exist.

    Three refusal gates:
      * :class:`RoleEscalationError` — the caller can't assign a role
        above their own rank. Owner can set anything; admin can set
        admin + member; member can't reach this code path (the route
        layer rejects them via ``require_org_admin``).
      * :class:`LastOwnerError` — demoting the only owner is refused.
      * :class:`BreakGlassInUseError` — so is demoting the SSO connection's
        break-glass owner.

    ``caller_role`` is the caller's role on this org (resolved by the
    route layer via :func:`require_org_admin`); ``updated_by_user_id`` is that
    same caller.
    """
    if new_role not in ALL_ROLES:
        raise ValueError(f"unknown role: {new_role!r}")
    if not _can_invite_role(caller_role, new_role):
        raise RoleEscalationError(
            f"{caller_role} cannot assign role {new_role!r} — "
            "callers can only set roles at or below their own rank"
        )
    member = await find_member(session, org_id=org_id, user_id=user_id)
    if member is None:
        return None
    if member.role == ROLE_OWNER and new_role != ROLE_OWNER:
        await _refuse_owner_loss(session, member, "demote")
    member.role = new_role
    member.updated_at = utcnow()
    member.updated_by_user_id = updated_by_user_id
    session.add(member)
    await session.commit()
    await session.refresh(member)
    return member
