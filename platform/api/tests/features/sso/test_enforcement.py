"""Who must sign in through the IdP: password, reset, Google and email changes
refused, the break-glass owner, and the owner's PATCH that turns it on."""

from __future__ import annotations

from collections.abc import Iterator
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from fastapi_users.password import PasswordHelper
from httpx_oauth.clients.google import GoogleOAuth2
from httpx_oauth.oauth2 import OAuth2Token
from sqlmodel import delete, select

from hexgate_api.constants import ROLE_ADMIN, ROLE_MEMBER, ROLE_OWNER
from hexgate_api.core import mailer
from hexgate_api.features.auth.service import build_google_oauth_router
from hexgate_api.main import _build_v1_router, app
from hexgate_api.models import (
    ApiKey,
    OAuthAccount,
    OrganizationMember,
    Project,
    SsoConnection,
    User,
)
from hexgate_api.settings import get_settings
from tests.features.sso.conftest import (
    ADMIN_ID,
    DASHBOARD,
    ISSUER,
    MEMBER_ID,
    ORIGIN,
    OWNER_ID,
    add_connection,
    as_user,
)

PROVIDER = "sso_acmeacmeacme"
PASSWORD = "correct-horse-battery"
REQUIRED = {"detail": {"code": "sso_required", "provider_id": PROVIDER}}
OWNER, MEMBER = f"{OWNER_ID}@acme.example", f"{MEMBER_ID}@acme.example"
# Nobody's domain, and one acme claims without having verified it.
OUTSIDER, PENDING = "out@other.example", "p@pending.example"


@pytest.fixture
async def sso(factory, client) -> TestClient:
    """acme verified acme.example; its three users have a password, not SSO."""
    domains = {"acme.example": True, "pending.example": False}
    await add_connection(factory, factory.org_id, PROVIDER, ISSUER, domains)
    hashed = PasswordHelper().hash(PASSWORD)
    async with factory() as s:
        for user in (await s.exec(select(User))).all():
            user.hashed_password = hashed
            s.add(user)
        for email in (OUTSIDER, PENDING):
            s.add(User(email=email, hashed_password=hashed))
        await s.commit()
    return client


@pytest.fixture
def sent() -> Iterator[list[str]]:
    """Recipients of the emails sent."""
    recipients: list[str] = []

    class Capture:
        async def send(self, *, to: str, subject: str, body: str) -> None:
            recipients.append(to)

    original = mailer.get_email_sender()
    mailer.set_email_sender(Capture())
    yield recipients
    mailer.set_email_sender(original)


async def link(factory, user_id: str) -> None:
    """What the user's first SSO sign-in leaves behind."""
    async with factory() as s:
        s.add(
            OAuthAccount(
                user_id=user_id,
                oauth_name="sso:0123456789abcdef",
                account_id=f"sub-{user_id}",
                account_email=f"{user_id}@acme.example",
                access_token="",
            )
        )
        await s.commit()


async def configure(factory, **values) -> None:
    async with factory() as s:
        conn = (await s.exec(select(SsoConnection))).one()
        for name, value in values.items():
            setattr(conn, name, value)
        s.add(conn)
        await s.commit()


async def connection(factory) -> SsoConnection:
    async with factory() as s:
        return (await s.exec(select(SsoConnection))).one()


async def set_role(factory, user_id: str, role: str) -> None:
    async with factory() as s:
        member = (
            await s.exec(
                select(OrganizationMember).where(
                    OrganizationMember.user_id == user_id,
                    OrganizationMember.org_id == factory.org_id,
                )
            )
        ).one()
        member.role = role
        s.add(member)
        await s.commit()


def login(client: TestClient, email: str, password: str = PASSWORD):
    return client.post(
        "/v1/auth/cookie/login", data={"username": email, "password": password}
    )


def forgot(client: TestClient, email: str):
    return client.post("/v1/auth/forgot-password", json={"email": email})


def patch(client: TestClient, url: str, user_id=OWNER_ID, **body):
    return client.patch(url, json=body, headers=as_user(user_id, **ORIGIN))


# --- password login and reset ----------------------------------------------


async def test_when_sso_user_then_right_password_refused(sso, factory) -> None:
    await link(factory, MEMBER_ID)

    for email in (MEMBER, MEMBER.upper()):
        response = login(sso, email)
        # The dashboard starts SSO from exactly this body.
        assert (response.status_code, response.json()) == (400, REQUIRED)
        assert "set-cookie" not in response.headers


async def test_when_not_enforced_then_wrong_password_hides_who_uses_sso(
    sso, factory
) -> None:
    await link(factory, MEMBER_ID)

    known = login(sso, MEMBER, "wrong")
    unknown = login(sso, "nobody@acme.example", "wrong")
    assert (known.status_code, known.content) == (400, unknown.content)
    assert unknown.json() == {"detail": "LOGIN_BAD_CREDENTIALS"}


async def test_when_not_enforced_then_reset_hides_who_uses_sso(
    sso, factory, sent
) -> None:
    await link(factory, MEMBER_ID)

    known, unknown = forgot(sso, MEMBER), forgot(sso, "nobody@acme.example")
    assert (known.status_code, known.content) == (202, unknown.content)
    assert unknown.status_code == 202
    assert sent == []


async def test_when_not_enforced_then_unlinked_user_keeps_password_and_reset(
    sso, sent
) -> None:
    assert login(sso, MEMBER).status_code == 204
    assert forgot(sso, MEMBER).status_code == 202
    assert sent == [MEMBER]


async def test_when_enforced_then_unlinked_and_unknown_users_refused(
    sso, factory, sent
) -> None:
    await configure(factory, enforced=True, break_glass_user_id=OWNER_ID)

    for email in (MEMBER, "nobody@acme.example", "x@eu.acme.example"):
        assert login(sso, email).json() == REQUIRED
        assert login(sso, email, "wrong").json() == REQUIRED
        # Alike, or the answer would tell which addresses have an account.
        reset = forgot(sso, email)
        assert (reset.status_code, reset.json()) == (400, REQUIRED)
    assert sent == []


@pytest.mark.parametrize("email", [OUTSIDER, PENDING])
async def test_when_enforced_then_other_and_unverified_domains_untouched(
    sso, factory, sent, email
) -> None:
    await configure(factory, enforced=True, break_glass_user_id=OWNER_ID)

    assert login(sso, email).status_code == 204
    assert forgot(sso, email).status_code == 202
    assert sent == [email]


async def test_when_google_linked_only_then_not_an_sso_user(sso, factory) -> None:
    async with factory() as s:
        s.add(
            OAuthAccount(
                user_id=MEMBER_ID,
                oauth_name="google",
                account_id="g",
                account_email=MEMBER,
                access_token="t",
            )
        )
        await s.commit()

    assert login(sso, MEMBER).status_code == 204


async def test_when_sso_disabled_then_no_login_refused(
    sso, factory, monkeypatch
) -> None:
    await link(factory, MEMBER_ID)
    await configure(factory, enforced=True, break_glass_user_id=OWNER_ID)
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()

    assert login(sso, MEMBER).status_code == 204
    assert forgot(sso, MEMBER).status_code == 202


# --- the break-glass owner -------------------------------------------------


@pytest.mark.parametrize("enforced", [True, False])
async def test_when_break_glass_owner_then_password_and_reset_allowed(
    sso, factory, sent, enforced
) -> None:
    await link(factory, OWNER_ID)
    await configure(factory, enforced=enforced, break_glass_user_id=OWNER_ID)

    assert login(sso, OWNER).status_code == 204
    assert login(sso, OWNER, "wrong").json() == {"detail": "LOGIN_BAD_CREDENTIALS"}
    assert forgot(sso, OWNER).status_code == 202
    assert sent == [OWNER]


@pytest.mark.parametrize("role", [ROLE_ADMIN, ROLE_MEMBER, None])
async def test_when_break_glass_user_no_longer_owner_then_refused(
    sso, factory, role
) -> None:
    await configure(factory, enforced=True, break_glass_user_id=OWNER_ID)
    if role:
        await set_role(factory, OWNER_ID, role)
    else:
        async with factory() as s:
            await s.exec(
                delete(OrganizationMember).where(OrganizationMember.user_id == OWNER_ID)
            )
            await s.commit()

    assert login(sso, OWNER).json() == REQUIRED


async def test_when_break_glass_account_deleted_then_enforcement_stays_on(
    sso, factory, url
) -> None:
    # What ON DELETE SET NULL leaves; SQLite does not run it.
    await configure(factory, enforced=True, break_glass_user_id=None)

    assert login(sso, OWNER).json() == REQUIRED
    assert login(sso, MEMBER).json() == REQUIRED
    assert sso.get(url, headers=as_user(OWNER_ID)).json()["enforced"] is True
    # An owner with a live session names another one, which keeps it on.
    assert patch(sso, url, break_glass_user_id=OWNER_ID).status_code == 204
    assert (await connection(factory)).enforced is True


# --- Google ----------------------------------------------------------------


@pytest.fixture
def google(sso, monkeypatch):
    """Sign in with Google as an address; the callback's response."""
    monkeypatch.setenv("HEXGATE_GOOGLE_CLIENT_ID", "id")
    monkeypatch.setenv("HEXGATE_GOOGLE_CLIENT_SECRET", "secret")

    async def token(self, code, redirect_uri, code_verifier=None):
        return OAuth2Token({"access_token": "t", "token_type": "bearer"})

    monkeypatch.setattr(GoogleOAuth2, "get_access_token", token)
    # Its own app: the shared one mounts the Google router only in its lifespan.
    google_app = FastAPI()
    google_app.include_router(_build_v1_router())
    google_app.include_router(build_google_oauth_router(), prefix="/v1/auth/google")
    google_app.dependency_overrides = app.dependency_overrides
    client = TestClient(google_app, follow_redirects=False)

    def sign_in(email: str, account_id: str = "google-sub"):
        async def id_email(self, token):
            return account_id, email

        monkeypatch.setattr(GoogleOAuth2, "get_id_email", id_email)
        start = client.get("/v1/auth/google/authorize").json()["authorization_url"]
        [state] = parse_qs(urlsplit(start).query)["state"]
        return client.get(
            "/v1/auth/google/callback", params={"code": "c", "state": state}
        )

    return sign_in


def sent_to_sso(response) -> None:
    assert response.status_code == 303
    assert response.headers["location"] == f"{DASHBOARD}/sso/start/{PROVIDER}"
    assert "hexgate_session" not in response.headers.get("set-cookie", "")


async def _google_links(factory) -> list[OAuthAccount]:
    async with factory() as s:
        return list(
            (
                await s.exec(
                    select(OAuthAccount).where(OAuthAccount.oauth_name == "google")
                )
            ).all()
        )


async def test_when_sso_user_then_google_starts_sso_and_links_nothing(
    google, factory
) -> None:
    await link(factory, MEMBER_ID)

    sent_to_sso(google(MEMBER))
    assert await _google_links(factory) == []


async def test_when_google_was_linked_before_sso_then_still_refused(
    google, factory
) -> None:
    assert "hexgate_session" in google(MEMBER).headers["set-cookie"]
    await link(factory, MEMBER_ID)

    # Whatever address the Google account has now, it opens this user.
    sent_to_sso(google("renamed@gmail.example"))


async def test_when_enforced_then_google_creates_no_user_on_the_domain(
    google, factory
) -> None:
    await configure(factory, enforced=True, break_glass_user_id=OWNER_ID)

    sent_to_sso(google("new@acme.example"))
    async with factory() as s:
        found = await s.exec(select(User).where(User.email == "new@acme.example"))
        assert found.first() is None
    for email, sub in ((OWNER, "g1"), (OUTSIDER, "g2"), ("new@other.example", "g3")):
        assert "hexgate_session" in google(email, sub).headers["set-cookie"]


# --- email change ----------------------------------------------------------


def change_me(client: TestClient, email: str, **body):
    """As the signed-in user: log in first, before anything is refused."""
    return client.patch("/v1/users/me", json={"email": email, **body})


async def test_when_sso_user_then_cannot_move_account_to_another_email(
    sso, factory
) -> None:
    assert login(sso, MEMBER).status_code == 204
    await link(factory, MEMBER_ID)

    refused = change_me(sso, "me@gmail.example")
    assert (refused.status_code, refused.json()) == (400, REQUIRED)
    assert change_me(sso, MEMBER).status_code == 200  # unchanged
    async with factory() as s:
        assert (await s.get(User, MEMBER_ID)).email == MEMBER


async def test_when_password_user_on_verified_domain_then_email_change_refused(
    sso, factory
) -> None:
    assert login(sso, MEMBER).status_code == 204

    refused = change_me(sso, "me@gmail.example")
    assert (refused.status_code, refused.json()) == (400, REQUIRED)
    async with factory() as s:
        assert (await s.get(User, MEMBER_ID)).email == MEMBER


@pytest.mark.parametrize("email", [OUTSIDER, PENDING, OWNER])
async def test_when_unverified_domain_or_break_glass_then_email_change_allowed(
    sso, factory, email
) -> None:
    await configure(factory, break_glass_user_id=OWNER_ID)
    assert login(sso, email).status_code == 204
    assert change_me(sso, "me@gmail.example").status_code == 200


# --- the owner's PATCH -----------------------------------------------------


async def test_patch_sso_happy_path(sso, factory, url, auth) -> None:
    auth.mode = "down"  # the way out of a broken sign-in must not need it

    response = patch(sso, url, enforced=True, break_glass_user_id=OWNER_ID)

    assert response.status_code == 204, response.text
    conn = await connection(factory)
    assert (conn.enforced, conn.break_glass_user_id) == (True, OWNER_ID)
    assert conn.updated_by_user_id == OWNER_ID
    assert login(sso, MEMBER).json() == REQUIRED
    assert patch(sso, url, enforced=False).status_code == 204
    assert (await connection(factory)).break_glass_user_id == OWNER_ID
    assert login(sso, MEMBER).status_code == 204
    assert auth.requests == []


async def test_when_break_glass_cleared_then_enforcement_ends(
    sso, factory, url
) -> None:
    await configure(factory, enforced=True, break_glass_user_id=OWNER_ID)

    assert patch(sso, url).status_code == 204  # nothing named, nothing changed
    assert (await connection(factory)).enforced is True
    assert patch(sso, url, break_glass_user_id=None).status_code == 204
    conn = await connection(factory)
    assert (conn.enforced, conn.break_glass_user_id) == (False, None)


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ({"enforced": True}, "sso_break_glass_required"),
        (
            {"enforced": True, "break_glass_user_id": None},
            "sso_break_glass_required",
        ),
        ({"break_glass_user_id": ADMIN_ID}, "sso_break_glass_not_owner"),
        ({"break_glass_user_id": "nobody"}, "sso_break_glass_not_owner"),
    ],
)
async def test_when_break_glass_missing_or_not_owner_then_422(
    sso, factory, url, body, code
) -> None:
    response = patch(sso, url, **body)

    assert (response.status_code, response.json()["detail"]) == (422, {"code": code})
    conn = await connection(factory)
    assert (conn.enforced, conn.break_glass_user_id) == (False, None)


async def test_when_stored_break_glass_was_demoted_then_cannot_enforce(
    sso, factory, url
) -> None:
    await configure(factory, break_glass_user_id=ADMIN_ID)

    response = patch(sso, url, enforced=True)

    assert response.json()["detail"] == {"code": "sso_break_glass_not_owner"}


async def test_when_patch_not_allowed_then_refused(
    sso, factory, url, monkeypatch
) -> None:
    for user_id in (ADMIN_ID, MEMBER_ID):
        assert patch(sso, url, user_id=user_id, enforced=False).status_code == 403
    assert sso.patch(url, json={}, headers=ORIGIN).status_code == 401
    assert sso.patch(url, json={}, headers=as_user(OWNER_ID)).status_code == 403
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()
    assert patch(sso, url, enforced=False).status_code == 404


async def test_when_no_connection_then_patch_404(client, url) -> None:
    response = patch(client, url, enforced=False)
    assert response.status_code == 404
    assert response.json()["detail"] == {"code": "sso_not_configured"}


# --- offboarding -----------------------------------------------------------


async def test_when_sso_user_removed_then_api_keys_revoked(sso, factory) -> None:
    await link(factory, MEMBER_ID)
    async with factory() as s:
        project = Project(id="p1", org_id=factory.org_id, name="p1")
        s.add(project)
        await s.flush()
        s.add(
            ApiKey(
                id="key",
                project_id=project.id,
                name="k",
                prefix="fty_live",
                secret="s",
                owner_user_id=MEMBER_ID,
            )
        )
        await s.commit()

    member = f"/v1/orgs/{factory.org_id}/members/{MEMBER_ID}"
    assert sso.delete(member, headers=as_user(OWNER_ID)).status_code == 204

    async with factory() as s:
        key = await s.get(ApiKey, "key")
        assert key.revoked_at is not None
        assert key.revoked_by_user_id == OWNER_ID


# --- the break-glass owner's membership ------------------------------------


async def test_when_break_glass_owner_then_not_removed_or_demoted(
    sso, factory, url
) -> None:
    await set_role(factory, ADMIN_ID, ROLE_OWNER)  # not the last-owner refusal
    assert patch(sso, url, break_glass_user_id=OWNER_ID).status_code == 204
    member = f"/v1/orgs/{factory.org_id}/members/{OWNER_ID}"

    def demote():
        return sso.patch(member, json={"role": "admin"}, headers=as_user(ADMIN_ID))

    # By another owner, by themself, and demoted.
    for response in (
        sso.delete(member, headers=as_user(ADMIN_ID)),
        sso.delete(member, headers=as_user(OWNER_ID)),
        demote(),
    ):
        assert response.status_code == 409
        assert response.json()["detail"] == {"code": "sso_break_glass_in_use"}
    assert patch(sso, url, break_glass_user_id=ADMIN_ID).status_code == 204
    assert demote().status_code == 200
    assert sso.delete(member, headers=as_user(ADMIN_ID)).status_code == 204


async def test_when_sso_disabled_then_break_glass_owner_can_leave(
    sso, factory, monkeypatch
) -> None:
    # The PATCH that would release them answers 404.
    await set_role(factory, ADMIN_ID, ROLE_OWNER)
    await configure(factory, break_glass_user_id=OWNER_ID)
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()

    member = f"/v1/orgs/{factory.org_id}/members/{OWNER_ID}"
    assert sso.delete(member, headers=as_user(ADMIN_ID)).status_code == 204
