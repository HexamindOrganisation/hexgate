"""Concurrent SSO sign-ins on a real Postgres, whose row locks SQLite ignores.

Skipped unless ``DATABASE_URL`` names a Postgres DSN (``make postgres-up``).
"""

from __future__ import annotations

import asyncio
import os
import secrets
from datetime import timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from fastapi_users.db import SQLAlchemyUserDatabase
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlmodel import SQLModel, col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_OWNER
from hexgate_api.core import keystore as keystore_mod
from hexgate_api.core.keystore import FileKeyStore
from hexgate_api.features.auth.service import UserManager, UserUpdate
from hexgate_api.features.oauth import grants
from hexgate_api.features.oauth.authorization import CheckedAuthorization
from hexgate_api.features.orgs import service as orgs_service
from hexgate_api.features.sso import exchange as exchange_mod
from hexgate_api.features.sso.domains import email_domain
from hexgate_api.models import (
    OAuthAccount,
    OAuthAuthorizationCode,
    OAuthRefreshToken,
    Organization,
    OrganizationMember,
    SsoConnection,
    User,
    utcnow,
)
from tests.features.sso.conftest import add_connection

pytestmark = pytest.mark.skipif(
    "postgres" not in os.environ.get("DATABASE_URL", ""),
    reason="set DATABASE_URL to a Postgres DSN to run (see `make postgres-up`)",
)

# Long enough for the other side to reach the lock it waits on.
PAUSE_SECONDS = 0.3


@pytest_asyncio.fixture
async def factory():
    engine = create_async_engine(os.environ["DATABASE_URL"])
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


@pytest_asyncio.fixture
async def acme(factory, tmp_path, monkeypatch):
    """``(org id, email)`` of a fresh org, whose connection verified the domain
    of an address with no user yet."""
    keys = FileKeyStore(base_dir=tmp_path / "keystore")
    keys.ensure_keypair()
    monkeypatch.setattr(keystore_mod, "keystore", keys)
    run = "pg-sso-" + secrets.token_hex(4)
    async with factory() as s:
        org = Organization(slug=run, name="acme")
        s.add(org)
        await s.commit()
    email = f"zoe@{run}.example"
    # Its provider id, the domain, is what ``_handoff`` puts in the token.
    domain = email_domain(email)
    await add_connection(factory, org.id, domain, "https://idp.example", {domain: True})
    yield org.id, email
    async with factory() as s:
        users = list((await s.exec(select(User.id).where(User.email == email))).all())
        members = col(OrganizationMember.user_id).in_(users)
        orgs = list(
            (await s.exec(select(OrganizationMember.org_id).where(members))).all()
        )
        for model in (OAuthRefreshToken, OAuthAuthorizationCode, OAuthAccount):
            await s.exec(delete(model).where(col(model.user_id).in_(users)))
        await s.exec(delete(OrganizationMember).where(members))
        # Its domain goes with it (ON DELETE CASCADE).
        await s.exec(delete(SsoConnection).where(SsoConnection.org_id == org.id))
        await s.exec(
            delete(Organization).where(col(Organization.id).in_([*orgs, org.id]))
        )
        await s.exec(delete(User).where(col(User.id).in_(users)))
        await s.commit()


def _handoff(email: str) -> exchange_mod.Handoff:
    return exchange_mod.Handoff(
        jti=secrets.token_hex(8),
        expires_at=utcnow() + timedelta(minutes=1),
        provider_id=email_domain(email),
        idp_iss="https://idp.example",
        idp_sub=email,
        email=email,
        email_verified=True,
    )


async def test_when_an_mcp_login_is_issued_during_the_link_then_no_deadlock(
    factory, acme
) -> None:
    org_id, email = acme
    async with factory() as s:
        user = User(email=email)
        s.add(user)
        await s.flush()
        code = OAuthAuthorizationCode(
            code_hash=secrets.token_hex(32),
            user_id=user.id,
            client_id="https://client.example",
            redirect_uri="https://client.example/cb",
            code_challenge="c",
            scopes_csv="",
            projects_csv="",
            resource="https://mcp.example",
            expires_at=utcnow() + timedelta(minutes=1),
            used_at=utcnow(),
        )
        s.add(code)
        await s.commit()

    async def link():
        async with factory() as s:
            await exchange_mod._sign_in(s, _handoff(email), org_id, "sso:pg")

    async with factory() as s:
        # issue_tokens' first step; the link then locks the user and waits here.
        await s.exec(
            select(OAuthAuthorizationCode.id)
            .where(OAuthAuthorizationCode.id == code.id)
            .with_for_update()
        )
        linking = asyncio.create_task(link())
        await asyncio.sleep(PAUSE_SECONDS)
        assert not linking.done()
        # Its insert checks the foreign key to the user row the link holds.
        issued = await grants.issue_tokens(
            s,
            user_id=user.id,
            client_id=code.client_id,
            client_name="client",
            scopes=["audit:read"],
            projects=["p"],
            resource=code.resource,
            authorization_code_id=code.id,
        )
    await linking

    assert issued is not None
    async with factory() as s:
        [row] = await s.exec(
            select(OAuthRefreshToken).where(OAuthRefreshToken.user_id == user.id)
        )
        assert row.revoked_at is not None  # the link ended the login it waited for


async def test_when_the_email_changes_during_the_link_then_the_change_is_refused(
    factory, acme, monkeypatch
) -> None:
    # Otherwise the squatter moves the account, link and membership included,
    # to an address of their own.
    org_id, email = acme
    async with factory() as s:
        s.add(User(email=email))
        await s.commit()
    reset, locked = exchange_mod._reset_sign_ins, asyncio.Event()

    async def slow_reset(*args):
        locked.set()
        await asyncio.sleep(PAUSE_SECONDS)
        await reset(*args)

    monkeypatch.setattr(exchange_mod, "_reset_sign_ins", slow_reset)

    async def link():
        async with factory() as s:
            await exchange_mod._sign_in(s, _handoff(email), org_id, "sso:pg")

    async with factory() as s:
        users = SQLAlchemyUserDatabase(s, User, OAuthAccount)
        squatter = await users.get_by_email(email)
        linking = asyncio.create_task(link())
        await locked.wait()
        with pytest.raises(HTTPException) as refused:
            await UserManager(users).update(
                UserUpdate(email=f"evil-{email}"), squatter, safe=True
            )
    await linking

    assert refused.value.status_code == 409
    async with factory() as s:
        [user] = await s.exec(select(User).where(User.id == squatter.id))
        assert (user.email, user.session_epoch) == (email, 1)


async def test_when_an_mcp_consent_lands_during_the_link_then_it_is_refused(
    factory, acme, monkeypatch
) -> None:
    # The link has revoked the codes it can see and is not committed yet: the
    # consent must wait for it, or its code outlives the reset.
    org_id, email = acme
    async with factory() as s:
        user = User(email=email)
        s.add(user)
        await s.commit()
    join, revoked = exchange_mod.join_unless_removed, asyncio.Event()

    async def slow_join(*args, **kwargs):
        revoked.set()
        await asyncio.sleep(PAUSE_SECONDS)
        await join(*args, **kwargs)

    monkeypatch.setattr(exchange_mod, "join_unless_removed", slow_join)

    async def link():
        async with factory() as s:
            await exchange_mod._sign_in(s, _handoff(email), org_id, "sso:pg")

    linking = asyncio.create_task(link())
    await revoked.wait()
    async with factory() as s:
        with pytest.raises(grants.SignInsReset):
            await grants.issue_code(
                s,
                user_id=user.id,
                session_epoch=0,
                request=CheckedAuthorization(
                    client=SimpleNamespace(client_id="https://client.example"),
                    redirect_uri="https://client.example/cb",
                    scopes=["audit:read"],
                    resource="https://mcp.example",
                    code_challenge="c",
                    state=None,
                ),
                projects=["p"],
            )
    await linking


async def test_when_two_tabs_sign_in_a_new_user_then_one_user_and_one_personal_org(
    factory, acme, monkeypatch
) -> None:
    org_id, email = acme
    new_slug = orgs_service._generate_unique_org_slug

    async def slow_slug(*args):
        # Unserialised, every tab has found no personal org by now, and each
        # would pick its own slug.
        await asyncio.sleep(PAUSE_SECONDS)
        return await new_slug(*args) + "-" + secrets.token_hex(3)

    monkeypatch.setattr(orgs_service, "_generate_unique_org_slug", slow_slug)

    async def tab():
        async with factory() as s:
            try:
                user, created = await exchange_mod._sign_in(
                    s, _handoff(email), org_id, "sso:pg"
                )
            except exchange_mod._RACES:
                await s.rollback()
                user, created = await exchange_mod._sign_in(
                    s, _handoff(email), org_id, "sso:pg"
                )
            await exchange_mod._ensure_personal_org(s, user, created=created)
            return user.id

    ids = await asyncio.gather(*(tab() for _ in range(5)))

    assert len(set(ids)) == 1
    async with factory() as s:
        rows = await s.exec(
            select(OrganizationMember).where(OrganizationMember.user_id == ids[0])
        )
        roles = [m.role for m in rows]
    assert sorted(roles) == ["member", ROLE_OWNER]
