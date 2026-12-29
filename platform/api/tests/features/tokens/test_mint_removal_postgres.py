"""An API-key mint racing its owner's removal from the org, on a real Postgres.

Each holds the owner's membership row until it commits, so the removal either
sees the key or the mint finds no membership. SQLite takes no row lock.
Skipped unless ``DATABASE_URL`` names a Postgres DSN (``make postgres-up``).
"""

from __future__ import annotations

import asyncio
import os
import secrets
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlmodel import SQLModel, col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_MEMBER, ROLE_OWNER
from hexgate_api.core import keystore as keystore_module
from hexgate_api.deps.org import require_org_member
from hexgate_api.features.members import service as members
from hexgate_api.features.tokens import router as tokens_router
from hexgate_api.models import (
    ApiKey,
    Organization,
    OrganizationMember,
    Project,
    User,
    new_uuid_str,
)
from hexgate_api.schemas import TokenMintRequest

pytestmark = pytest.mark.skipif(
    "postgres" not in os.environ.get("DATABASE_URL", ""),
    reason="set DATABASE_URL to a Postgres DSN to run (see `make postgres-up`)",
)

# Long enough for a call nothing holds back to finish.
BLOCKED_SECONDS = 0.5


@pytest_asyncio.fixture
async def factory():
    engine = create_async_engine(os.environ["DATABASE_URL"])
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


@pytest_asyncio.fixture
async def org(factory, monkeypatch, tmp_path):
    """An org with an owner, a plain member and a project; deleted afterwards."""

    async def no_default_project(session) -> None:
        """The org's own project is the one under test."""

    monkeypatch.setattr(tokens_router, "ensure_default_project", no_default_project)
    keystore = keystore_module.FileKeyStore(base_dir=tmp_path)
    keystore.ensure_keypair()
    monkeypatch.setattr(keystore_module, "keystore", keystore)
    run = "pg-mint-" + secrets.token_hex(4)
    owner = User(email=f"owner@{run}.example")
    leaver = User(email=f"leaver@{run}.example")
    org = Organization(slug=run, name=run)
    project = Project(id=new_uuid_str(), org_id=org.id, name=run)
    async with factory() as session:
        session.add_all([owner, leaver, org])
        await session.flush()
        session.add(project)
        for user, role in ((owner, ROLE_OWNER), (leaver, ROLE_MEMBER)):
            session.add(OrganizationMember(user_id=user.id, org_id=org.id, role=role))
        await session.commit()
    yield SimpleNamespace(id=org.id, project_id=project.id, owner=owner, leaver=leaver)
    async with factory() as session:
        for model, where in (
            (ApiKey, ApiKey.project_id == project.id),
            (OrganizationMember, OrganizationMember.org_id == org.id),
            (Project, Project.id == project.id),
            (Organization, Organization.id == org.id),
            (User, col(User.id).in_([owner.id, leaver.id])),
        ):
            await session.exec(delete(model).where(where))
        await session.commit()


@pytest.fixture(params=["leaver", "owner"])
def minter(request, org) -> User:
    """Who mints the leaver's key: themselves, or the owner on their behalf."""
    return getattr(org, request.param)


def _pause(monkeypatch: pytest.MonkeyPatch, module, name: str):
    """Hold the module's function just before it returns: (reached, release)."""
    reached, release = asyncio.Event(), asyncio.Event()
    original = getattr(module, name)

    async def paused(*args, **kwargs):
        result = await original(*args, **kwargs)
        reached.set()
        await release.wait()
        return result

    monkeypatch.setattr(module, name, paused)
    return reached, release


async def _mint(factory, org, minter: User):
    """The mint POST for a key the leaver owns: its gate, then its handler."""
    async with factory() as session:
        await require_org_member(org.project_id, user=minter, session=session)
        return await tokens_router.mint_token(
            org.project_id,
            TokenMintRequest(name="k", owner_user_id=org.leaver.id),
            user=minter,
            session=session,
        )


async def _remove(factory, org):
    async with factory() as session:
        return await members.remove_member(
            session,
            org_id=org.id,
            user_id=org.leaver.id,
            removed_by_user_id=org.owner.id,
        )


async def _keys(factory, org) -> list[ApiKey]:
    async with factory() as session:
        rows = await session.exec(
            select(ApiKey).where(ApiKey.project_id == org.project_id)
        )
        return list(rows.all())


async def _is_blocked(task: asyncio.Task) -> bool:
    done, _ = await asyncio.wait({task}, timeout=BLOCKED_SECONDS)
    return not done


async def test_when_mint_checked_first_then_removal_waits_and_revokes_its_key(
    factory, org, minter, monkeypatch
) -> None:
    reached, release = _pause(monkeypatch, tokens_router, "resolve_mint_owner")
    async with asyncio.timeout(20), asyncio.TaskGroup() as tasks:
        tasks.create_task(_mint(factory, org, minter))
        await reached.wait()
        removal = tasks.create_task(_remove(factory, org))
        blocked = await _is_blocked(removal)
        release.set()

    [key] = await _keys(factory, org)
    assert blocked
    assert key.revoked_at is not None
    assert removal.result().revoked_key_count == 1


async def test_when_removal_sweeps_first_then_mint_waits_and_is_refused(
    factory, org, minter, monkeypatch
) -> None:
    reached, release = _pause(monkeypatch, members, "revoke_owned_keys")
    async with asyncio.timeout(20), asyncio.TaskGroup() as tasks:
        tasks.create_task(_remove(factory, org))
        await reached.wait()
        mint = asyncio.create_task(_mint(factory, org, minter))
        blocked = await _is_blocked(mint)
        release.set()

    with pytest.raises(HTTPException) as refused:
        await mint
    assert blocked
    assert refused.value.status_code == 403
    assert await _keys(factory, org) == []
