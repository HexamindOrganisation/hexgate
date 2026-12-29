"""A consent racing the user's removal from the org, on a real Postgres.

Each holds the membership row until it commits, so the removal either sees the
consent's code or the consent finds no membership. SQLite takes no row lock.
Skipped unless ``DATABASE_URL`` names a Postgres DSN (``make postgres-up``).
"""

from __future__ import annotations

import asyncio
import os
import secrets
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException, Response
from pydantic import AnyUrl
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlmodel import SQLModel, col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_MEMBER
from hexgate_api.features.members import service as members
from hexgate_api.features.oauth import grants
from hexgate_api.features.oauth import router as oauth_router
from hexgate_api.features.oauth.authorization import CheckedAuthorization
from hexgate_api.models import (
    OAuthAuthorizationCode,
    Organization,
    OrganizationMember,
    Project,
    User,
    new_uuid_str,
)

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
async def member(factory):
    """A user in one org with one project; deleted afterwards."""
    run = "pg-consent-" + secrets.token_hex(4)
    user = User(email=f"{run}@example.test")
    org = Organization(slug=run, name=run)
    project = Project(id=new_uuid_str(), org_id=org.id, name=run)
    async with factory() as session:
        session.add_all([user, org])
        await session.flush()
        session.add(project)
        session.add(
            OrganizationMember(user_id=user.id, org_id=org.id, role=ROLE_MEMBER)
        )
        await session.commit()
    yield SimpleNamespace(user=user, org_id=org.id, project_id=project.id)
    async with factory() as session:
        for model, where in (
            (OAuthAuthorizationCode, OAuthAuthorizationCode.user_id == user.id),
            (OrganizationMember, OrganizationMember.org_id == org.id),
            (Project, Project.id == project.id),
            (Organization, Organization.id == org.id),
            (User, User.id == user.id),
        ):
            await session.exec(delete(model).where(where))
        await session.commit()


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


async def _consent(factory, member):
    """The consent POST's handler, its client already checked."""
    checked = CheckedAuthorization(
        client=SimpleNamespace(client_id="https://client.example/meta.json"),
        redirect_uri=AnyUrl("http://localhost/callback"),
        scopes=["policy:read"],
        code_challenge="c",
        resource="https://app.example/mcp",
        state=None,
    )

    async def json():
        return {"projects": [member.project_id]}

    async def check_request(params):
        return checked

    async with factory() as session:
        return await oauth_router.api_consent(
            request=SimpleNamespace(json=json),
            response=Response(),
            user=member.user,
            session=session,
            provider=SimpleNamespace(check_request=check_request),
        )


async def _remove(factory, member):
    async with factory() as session:
        return await members.remove_member(
            session,
            org_id=member.org_id,
            user_id=member.user.id,
            removed_by_user_id=member.user.id,
        )


async def _codes(factory, member) -> list[OAuthAuthorizationCode]:
    async with factory() as session:
        rows = await session.exec(
            select(OAuthAuthorizationCode).where(
                col(OAuthAuthorizationCode.user_id) == member.user.id
            )
        )
        return list(rows.all())


async def _is_blocked(task: asyncio.Task) -> bool:
    done, _ = await asyncio.wait({task}, timeout=BLOCKED_SECONDS)
    return not done


async def test_when_consent_checked_first_then_removal_waits_and_ends_its_code(
    factory, member, monkeypatch
) -> None:
    reached, release = _pause(monkeypatch, grants, "_hold_reachable")
    async with asyncio.timeout(20), asyncio.TaskGroup() as tasks:
        tasks.create_task(_consent(factory, member))
        await reached.wait()
        removal = tasks.create_task(_remove(factory, member))
        blocked = await _is_blocked(removal)
        release.set()

    [code] = await _codes(factory, member)
    # Marked replayed: it can start no login.
    assert (blocked, code.replayed_at is not None) == (True, True)
    assert removal.result().removed


async def test_when_removal_sweeps_first_then_consent_waits_and_is_refused(
    factory, member, monkeypatch
) -> None:
    reached, release = _pause(monkeypatch, members, "end_org_logins")
    async with asyncio.timeout(20), asyncio.TaskGroup() as tasks:
        tasks.create_task(_remove(factory, member))
        await reached.wait()
        consent = asyncio.create_task(_consent(factory, member))
        blocked = await _is_blocked(consent)
        release.set()

    with pytest.raises(HTTPException) as refused:
        await consent
    assert (blocked, refused.value.status_code) == (True, 400)
    assert await _codes(factory, member) == []
