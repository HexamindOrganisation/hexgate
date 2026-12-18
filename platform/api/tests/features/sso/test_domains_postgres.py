"""Two orgs verifying a domain and its child at once, on a real Postgres.

The advisory lock is what keeps them apart: the parent and the child are
different rows, so the unique index on verified domains never sees a
conflict, and without the lock the loser ends in a database error. Skipped unless ``DATABASE_URL`` names a
Postgres DSN (``make postgres-up``).
"""

from __future__ import annotations

import asyncio
import os
import secrets

import pytest
import pytest_asyncio
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlmodel import SQLModel, col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_OWNER
from hexgate_api.features.sso import dns as sso_dns
from hexgate_api.features.sso import domains
from hexgate_api.models import (
    Organization,
    OrganizationMember,
    SsoConnection,
    SsoDomain,
    User,
)

pytestmark = pytest.mark.skipif(
    "postgres" not in os.environ.get("DATABASE_URL", ""),
    reason="set DATABASE_URL to a Postgres DSN to run (see `make postgres-up`)",
)

# Long enough that both verifications are inside the locked section at once
# when nothing serialises them.
PAUSE_SECONDS = 0.3


@pytest_asyncio.fixture
async def factory():
    engine = create_async_engine(os.environ["DATABASE_URL"])
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


@pytest_asyncio.fixture
async def race(factory, monkeypatch):
    """Two orgs' connections claiming ``<run>.example`` and its ``eu.`` child,
    both TXT records published; deleted afterwards."""
    run = "pg-race-" + secrets.token_hex(4)
    parent, child = f"{run}.example", f"eu.{run}.example"
    conns = []
    async with factory() as session:
        for name in ("a", "b"):
            user = User(email=f"{name}@{run}.example")
            org = Organization(slug=f"{run}-{name}", name=name)
            session.add_all([user, org])
            await session.flush()
            session.add(
                OrganizationMember(user_id=user.id, org_id=org.id, role=ROLE_OWNER)
            )
            conn = SsoConnection(
                org_id=org.id,
                provider_id=f"sso_{run}{name}",
                protocol="oidc",
                issuer="https://idp.example",
                issuer_key="0" * 16,
                client_id=name,
                created_by_user_id=user.id,
            )
            session.add(conn)
            conns.append(conn)
        await session.flush()
        for conn, domain in zip(conns, (parent, child)):
            session.add(
                SsoDomain(
                    connection_id=conn.id,
                    domain=domain,
                    verification_token=f"token-{domain}",
                )
            )
        await session.commit()

    async def txt_records(name: str) -> list[str]:
        return [f"hexgate-verification=token-{name.split('.', 1)[1]}"]

    monkeypatch.setattr(sso_dns, "txt_records", txt_records)
    taken = domains._taken

    async def slow_taken(*args):
        result = await taken(*args)
        await asyncio.sleep(PAUSE_SECONDS)
        return result

    monkeypatch.setattr(domains, "_taken", slow_taken)
    yield conns, (parent, child)
    async with factory() as session:
        conn_ids = [c.id for c in conns]
        org_ids = [c.org_id for c in conns]
        # Their domains go with them (ON DELETE CASCADE).
        await session.exec(
            delete(SsoConnection).where(col(SsoConnection.id).in_(conn_ids))
        )
        await session.exec(
            delete(OrganizationMember).where(
                col(OrganizationMember.org_id).in_(org_ids)
            )
        )
        await session.exec(
            delete(Organization).where(col(Organization.id).in_(org_ids))
        )
        await session.exec(
            delete(User).where(col(User.email).endswith(f"@{run}.example"))
        )
        await session.commit()


async def _verify_both(factory, conns, names):
    async def one(conn, name):
        async with factory() as session:
            return await domains.verify_domain(
                session, conn, name, conn.created_by_user_id
            )

    return await asyncio.gather(
        *(one(conn, name) for conn, name in zip(conns, names)),
        return_exceptions=True,
    )


async def _rows(factory, conns) -> list[SsoDomain]:
    ids = [c.id for c in conns]
    async with factory() as session:
        rows = await session.exec(
            select(SsoDomain).where(col(SsoDomain.connection_id).in_(ids))
        )
        return list(rows.all())


async def test_when_parent_and_child_verified_at_once_then_one_wins(factory, race):
    conns, names = race

    results = await _verify_both(factory, conns, names)

    assert sorted(type(r).__name__ for r in results) == ["DomainTaken", "datetime"]
    # The winner evicted the loser's unverified claim.
    [row] = await _rows(factory, conns)
    assert row.verified_at is not None


async def test_when_lock_skipped_then_loser_fails_with_a_db_error(
    factory, race, monkeypatch
):
    """What the lock buys: without it both pass the check, then each evicts
    the other's row, so the loser dies on a deadlock or a vanished row (a
    500) instead of answering 409 ``sso_domain_taken``."""

    async def no_lock(session, key):
        return None

    monkeypatch.setattr(domains, "advisory_xact_lock", no_lock)
    conns, names = race

    results = await _verify_both(factory, conns, names)

    errors = [r for r in results if isinstance(r, Exception)]
    assert len(errors) == 1
    assert not isinstance(errors[0], domains.DomainTaken)
