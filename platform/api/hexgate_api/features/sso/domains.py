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
from datetime import datetime

import idna
from publicsuffixlist import PublicSuffixList
from sqlalchemy import delete, or_
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.core.locks import advisory_xact_lock
from hexgate_api.features.sso import dns
from hexgate_api.models import SsoConnection, SsoDomain, utcnow

# Each domain costs IDNA, the suffix check and a conflict query, so one PUT
# listing thousands would stall the only worker; no rate limit helps there.
MAX_DOMAINS = 50
TXT_PREFIX = "_hexgate-verification"
TXT_VALUE_PREFIX = "hexgate-verification="
# Hexgate's own domain: a customer claiming it would route our staff's
# sign-ins to their IdP.
RESERVED = "hexgate.ai"

# The list bundled with the package; never fetched at runtime.
_psl = PublicSuffixList()


class _DomainError(Exception):
    def __init__(self, domain: str):
        super().__init__(domain)
        self.domain = domain


class DomainNotAllowed(_DomainError):
    """Not a domain, a public suffix, or Hexgate's own."""


class TooManyDomains(Exception):
    """A PUT listed more than ``MAX_DOMAINS`` domains."""


class DomainTaken(_DomainError):
    """Another org has verified this domain, a parent or a child."""


class DomainNotClaimed(Exception):
    """This org's connection does not claim the domain."""


class TxtNotFound(Exception):
    """No TXT record holds the domain's verification value."""


def normalise(raw: str) -> str:
    """Lowercase, IDNA (punycode), no trailing dot; refused if not claimable."""
    # IDNA first: UTS-46 lowercases and maps other full stops ("。") to ".",
    # so only after it is the trailing dot the one to strip.
    try:
        domain = idna.encode(raw.strip(), uts46=True).decode("ascii")
    except idna.IDNAError:
        raise DomainNotAllowed(raw) from None
    domain = domain.removesuffix(".")
    if "" in domain.split("."):
        raise DomainNotAllowed(raw)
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


async def list_domains(session: AsyncSession, connection_id: str) -> list[SsoDomain]:
    rows = await session.exec(
        select(SsoDomain)
        .where(SsoDomain.connection_id == connection_id)
        .order_by(col(SsoDomain.domain))
    )
    return list(rows.all())


async def replace_domains(
    session: AsyncSession, conn: SsoConnection, domains: list[str], actor_id: str
) -> None:
    """Make the connection claim exactly ``domains`` (already normalised).

    A domain kept across the PUT keeps its row, so its token and
    ``verified_at``; a removed one's row is deleted. Raises ``DomainTaken``.
    """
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
                    created_by_user_id=actor_id,
                )
            )
    await session.flush()


async def delete_domains(session: AsyncSession, connection_id: str) -> None:
    """With the connection: SQLite does not enforce the FK's cascade."""
    await session.exec(
        delete(SsoDomain).where(col(SsoDomain.connection_id) == connection_id)
    )


async def verify_domain(
    session: AsyncSession, conn: SsoConnection, raw: str, actor_id: str
) -> datetime:
    """Check the TXT record and take the domain; commits.

    Raises ``DomainNotClaimed``, ``TxtNotFound`` or ``DomainTaken``.
    """
    try:
        domain = normalise(raw)
    except DomainNotAllowed:
        raise DomainNotClaimed from None
    row = (
        await session.exec(
            select(SsoDomain).where(
                SsoDomain.connection_id == conn.id, SsoDomain.domain == domain
            )
        )
    ).first()
    # Hands the connection back to the pool for the lookup, which may take
    # seconds. The lookup also runs before the lock, so a slow resolver never
    # holds it.
    await session.commit()
    if row is None:
        raise DomainNotClaimed
    if row.verified_at is not None:
        return row.verified_at
    if txt_value(row.verification_token) not in await dns.txt_records(txt_name(domain)):
        raise TxtNotFound
    await advisory_xact_lock(session, registrable(domain))
    if await _taken(session, conn.org_id, domain):
        raise DomainTaken(domain)
    token = row.verification_token
    # The owner's PUT or the connection's delete may have removed the claim
    # during the lookup; FOR UPDATE holds it until this transaction ends.
    row = (
        await session.exec(
            select(SsoDomain)
            .where(SsoDomain.connection_id == conn.id, SsoDomain.domain == domain)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).first()
    if row is None or row.verification_token != token:
        raise DomainNotClaimed
    if row.verified_at is not None:
        return row.verified_at
    verified_at = row.verified_at = utcnow()
    row.verified_by_user_id = actor_id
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


def email_domain(email: str) -> str | None:
    """The normalised domain of an email; None when it has none we route."""
    _, at, raw = email.rpartition("@")
    if not at:
        return None
    try:
        return normalise(raw)
    except DomainNotAllowed:
        return None


async def route(session: AsyncSession, domain: str) -> SsoConnection | None:
    """The connection that verified ``domain``, exactly or else its longest
    verified parent; None when none has."""
    candidates = _self_and_parents(domain)
    rows = await session.exec(
        select(SsoDomain.domain, SsoConnection)
        .join(SsoConnection, col(SsoConnection.id) == SsoDomain.connection_id)
        .where(
            col(SsoDomain.domain).in_(candidates),
            col(SsoDomain.verified_at).is_not(None),
        )
    )
    owners = dict(rows.all())
    # Ordered longest first, so the exact domain wins over any parent.
    return next((owners[name] for name in candidates if name in owners), None)


async def has_verified_domain(session: AsyncSession, provider_id: str) -> bool:
    """Whether the connection ``provider_id`` names has verified any domain."""
    rows = await session.exec(
        select(SsoDomain.id)
        .join(SsoConnection, col(SsoConnection.id) == SsoDomain.connection_id)
        .where(
            SsoConnection.provider_id == provider_id,
            col(SsoDomain.verified_at).is_not(None),
        )
        .limit(1)
    )
    return rows.first() is not None


async def admits(session: AsyncSession, provider_id: str, email: str) -> bool:
    """The email's domain routes to the connection ``provider_id`` names:
    admission and discover share one rule."""
    domain = email_domain(email)
    conn = None if domain is None else await route(session, domain)
    return conn is not None and conn.provider_id == provider_id
