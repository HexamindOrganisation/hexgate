"""The email domains an SSO connection claims, and their DNS verification.

An org claims a domain on its connection's PUT and proves it by publishing a
TXT record. Until it verifies, its claim blocks no one: another org may claim
the same domain, so nobody can squat a customer's domain by claiming it first.
Verifying is what takes a domain: it is refused when another org has verified
the domain, a parent or a child, and it evicts every other org's unverified
claim on them. Verifications run under a Postgres advisory lock on the
registrable domain, which a domain, its parents and its children all share,
so two orgs verifying ``a.com`` and ``eu.a.com`` at once cannot both win.
"""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta

import idna
from publicsuffixlist import PublicSuffixList
from sqlalchemy import delete, or_, text
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.features.sso import dns
from hexgate_api.models import SsoConnection, SsoDomain, utcnow

CLAIM_TTL = timedelta(days=7)
TXT_PREFIX = "_hexgate-verification"
TXT_VALUE_PREFIX = "hexgate-verification="
# Hexgate's own domain: a customer claiming it would route our staff's
# sign-ins to their IdP.
RESERVED = "hexgate.ai"

# The list bundled with the package; never fetched at runtime.
_psl = PublicSuffixList()


class DomainNotAllowed(Exception):
    """Not a domain, a public suffix, or Hexgate's own."""

    def __init__(self, domain: str):
        super().__init__(domain)
        self.domain = domain


class DomainTaken(Exception):
    """Another org has verified this domain, a parent or a child."""

    def __init__(self, domain: str):
        super().__init__(domain)
        self.domain = domain


class DomainNotClaimed(Exception):
    """This org's connection does not claim the domain."""


class TxtNotFound(Exception):
    """No TXT record holds the domain's verification value."""


def normalise(raw: str) -> str:
    """Lowercase, IDNA (punycode), no trailing dot; refused if not claimable."""
    domain = raw.strip().lower().rstrip(".")
    try:
        domain = idna.encode(domain, uts46=True).decode("ascii")
    except idna.IDNAError:
        raise DomainNotAllowed(raw) from None
    # A public suffix (any single label included) has no registrable domain.
    if registrable(domain) is None:
        raise DomainNotAllowed(raw)
    if domain == RESERVED or domain.endswith("." + RESERVED):
        raise DomainNotAllowed(raw)
    return domain


def normalise_all(raws: list[str]) -> list[str]:
    """Each domain normalised, duplicates dropped, order kept."""
    return list(dict.fromkeys(normalise(raw) for raw in raws))


def registrable(domain: str) -> str | None:
    """The registrable domain (``eu.a.com`` -> ``a.com``); None for a public suffix."""
    return _psl.privatesuffix(domain)


def txt_name(domain: str) -> str:
    return f"{TXT_PREFIX}.{domain}"


def txt_value(token: str) -> str:
    return TXT_VALUE_PREFIX + token


def _self_and_parents(domain: str) -> list[str]:
    """``eu.a.com`` -> [eu.a.com, a.com]: up to the registrable domain only,
    since nothing above it can be claimed."""
    top = registrable(domain)
    labels = domain.split(".")
    names = [".".join(labels[i:]) for i in range(len(labels))]
    return names[: names.index(top) + 1]


def _related(domain: str):
    """The domain, its parents and its children, as a WHERE clause."""
    return or_(
        col(SsoDomain.domain).in_(_self_and_parents(domain)),
        col(SsoDomain.domain).endswith("." + domain, autoescape=True),
    )


def _other_orgs(org_id: str):
    return col(SsoDomain.connection_id).in_(
        select(SsoConnection.id).where(SsoConnection.org_id != org_id)
    )


async def _taken(session: AsyncSession, org_id: str, domain: str) -> bool:
    """Another org has verified the domain, a parent or a child."""
    row = await session.exec(
        select(SsoDomain.id).where(
            _related(domain),
            _other_orgs(org_id),
            col(SsoDomain.verified_at).is_not(None),
        )
    )
    return row.first() is not None


async def sweep_expired(session: AsyncSession) -> None:
    """Delete every unverified claim older than ``CLAIM_TTL``."""
    await session.exec(
        delete(SsoDomain).where(
            col(SsoDomain.verified_at).is_(None),
            col(SsoDomain.claimed_at) < utcnow() - CLAIM_TTL,
        )
    )


async def list_domains(session: AsyncSession, connection_id: str) -> list[SsoDomain]:
    rows = await session.exec(
        select(SsoDomain)
        .where(SsoDomain.connection_id == connection_id)
        .order_by(col(SsoDomain.domain))
    )
    return list(rows.all())


async def replace_domains(
    session: AsyncSession, conn: SsoConnection, domains: list[str]
) -> None:
    """Make the connection claim exactly ``domains`` (already normalised).

    A domain kept across the PUT keeps its row, so its token and
    ``verified_at``; a removed one's row is deleted. Raises ``DomainTaken``.
    """
    await sweep_expired(session)
    for domain in domains:
        if await _taken(session, conn.org_id, domain):
            raise DomainTaken(domain)
    existing = {row.domain: row for row in await list_domains(session, conn.id)}
    for domain, row in existing.items():
        if domain not in domains:
            await session.delete(row)
    for domain in domains:
        if domain not in existing:
            session.add(
                SsoDomain(
                    connection_id=conn.id,
                    domain=domain,
                    verification_token=secrets.token_urlsafe(32),
                )
            )
    await session.flush()


async def delete_domains(session: AsyncSession, connection_id: str) -> None:
    """With the connection: SQLite does not enforce the FK's cascade."""
    await session.exec(
        delete(SsoDomain).where(col(SsoDomain.connection_id) == connection_id)
    )


async def verify_domain(
    session: AsyncSession, conn: SsoConnection, raw: str
) -> datetime:
    """Check the TXT record and take the domain; commits.

    Raises ``DomainNotClaimed``, ``TxtNotFound`` or ``DomainTaken``.
    """
    try:
        domain = normalise(raw)
    except DomainNotAllowed:
        raise DomainNotClaimed from None
    # Committed at once, so an expired claim is gone even when this fails.
    await sweep_expired(session)
    await session.commit()
    row = (
        await session.exec(
            select(SsoDomain).where(
                SsoDomain.connection_id == conn.id, SsoDomain.domain == domain
            )
        )
    ).first()
    if row is None:
        raise DomainNotClaimed
    if row.verified_at is not None:
        return row.verified_at
    # The lookup runs before the lock, so a slow resolver never holds it.
    if txt_value(row.verification_token) not in await dns.txt_records(txt_name(domain)):
        raise TxtNotFound
    await _lock(session, domain)
    if await _taken(session, conn.org_id, domain):
        raise DomainTaken(domain)
    verified_at = row.verified_at = utcnow()
    session.add(row)
    await session.exec(
        delete(SsoDomain).where(
            _related(domain),
            _other_orgs(conn.org_id),
            col(SsoDomain.verified_at).is_(None),
        )
    )
    await session.commit()
    return verified_at


async def _lock(session: AsyncSession, domain: str) -> None:
    """Serialise verifications of one registrable domain until commit.

    Postgres only: SQLite backs local dev and the tests, one writer at a time.
    """
    connection = await session.connection()
    if connection.dialect.name == "postgresql":
        await session.exec(
            text("SELECT pg_advisory_xact_lock(hashtext(:key))").bindparams(
                key=registrable(domain)
            )
        )
