"""A member leaving an org ends their AI clients' logins that reach it."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import (
    DEFAULT_ORG_ID,
    DEFAULT_PROJECT_ID,
    DEFAULT_USER_ID,
    ROLE_MEMBER,
    ROLE_OWNER,
)
from hexgate_api.features.members.service import LastOwnerError, remove_member
from hexgate_api.models import (
    ApiKey,
    OAuthRefreshToken,
    OrganizationMember,
)
from tests.features.oauth.consent_flow import (
    OTHER_ORG_ID,
    OTHER_PROJECT_ID,
    OTHER_USER_ID,
    code_of,
    consent,
    login,
    redeem,
    refresh,
    rows,
)


@pytest.fixture
async def two_orgs(consent_client: TestClient, engine) -> TestClient:
    """The user and the other user are both in both orgs, so either can go."""
    async with AsyncSession(engine) as s:
        for user_id, org_id, role in (
            (DEFAULT_USER_ID, OTHER_ORG_ID, ROLE_MEMBER),
            (OTHER_USER_ID, DEFAULT_ORG_ID, ROLE_OWNER),
        ):
            s.add(OrganizationMember(user_id=user_id, org_id=org_id, role=role))
        await s.commit()
    return consent_client


async def _leave(engine, org_id: str = DEFAULT_ORG_ID):
    async with AsyncSession(engine) as s:
        return await remove_member(
            s, org_id=org_id, user_id=DEFAULT_USER_ID, removed_by_user_id=OTHER_USER_ID
        )


async def test_remove_member_ends_keys_and_logins_happy_path(
    two_orgs: TestClient, engine
) -> None:
    async with AsyncSession(engine) as s:
        s.add(
            ApiKey(
                id="key",
                project_id=DEFAULT_PROJECT_ID,
                name="k",
                prefix="fty_live",
                secret="s",
                owner_user_id=DEFAULT_USER_ID,
            )
        )
        await s.commit()
    first = login(two_orgs)
    current = refresh(two_orgs, first["refresh_token"]).json()

    removal = await _leave(engine)

    # Counts the login's live token, not its rotated-away one.
    assert (removal.revoked_key_count, removal.ended_login_count) == (1, 1)
    assert refresh(two_orgs, current["refresh_token"]).status_code == 400
    [key] = await rows(engine, ApiKey)
    assert key.revoked_at is not None
    async with AsyncSession(engine) as s:
        last = await s.exec(
            select(OAuthRefreshToken).where(OAuthRefreshToken.replaced_by_id.is_(None))
        )
        assert last.one().revoked_by_user_id == OTHER_USER_ID


async def test_when_login_names_two_orgs_then_ended_whole(
    two_orgs: TestClient, engine
) -> None:
    both = consent(two_orgs, projects=[OTHER_PROJECT_ID, DEFAULT_PROJECT_ID])
    tokens = redeem(two_orgs, code_of(both)).json()

    await _leave(engine)

    assert refresh(two_orgs, tokens["refresh_token"]).status_code == 400


async def test_when_login_only_reaches_another_org_or_is_anothers_then_lives(
    two_orgs: TestClient, engine
) -> None:
    elsewhere = redeem(
        two_orgs, code_of(consent(two_orgs, projects=[OTHER_PROJECT_ID]))
    ).json()
    headers = {"X-Dev-User": OTHER_USER_ID, "Origin": "https://dashboard.hexgate.test"}
    anothers = redeem(two_orgs, code_of(consent(two_orgs, headers=headers))).json()

    assert (await _leave(engine)).ended_login_count == 0

    assert refresh(two_orgs, elsewhere["refresh_token"]).status_code == 200
    assert refresh(two_orgs, anothers["refresh_token"]).status_code == 200


async def test_when_code_not_redeemed_yet_then_it_starts_no_login(
    two_orgs: TestClient, engine
) -> None:
    code = code_of(consent(two_orgs))
    other_code = code_of(consent(two_orgs, projects=[OTHER_PROJECT_ID]))

    await _leave(engine)

    assert redeem(two_orgs, code).status_code == 400
    assert redeem(two_orgs, other_code).status_code == 200


async def test_when_removal_refused_then_no_login_ended(
    consent_client: TestClient, engine
) -> None:
    tokens = login(consent_client)

    with pytest.raises(LastOwnerError):
        await _leave(engine)

    assert refresh(consent_client, tokens["refresh_token"]).status_code == 200


async def test_when_removal_does_not_commit_then_login_lives(
    two_orgs: TestClient, engine, monkeypatch
) -> None:
    tokens = login(two_orgs)

    async def fail(self) -> None:
        raise RuntimeError("commit failed")

    with monkeypatch.context() as m:
        m.setattr(AsyncSession, "commit", fail)
        with pytest.raises(RuntimeError):
            await _leave(engine)

    assert refresh(two_orgs, tokens["refresh_token"]).status_code == 200
