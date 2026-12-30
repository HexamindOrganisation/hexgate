"""SSO sign-in: discover, and the exchange of auth's hand-off token for a session.

Hand-off tokens are signed here with a test Ed25519 key that a fake auth
serves as its JWKS, so every check of the real verifier runs.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid
from datetime import timedelta

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import HTTPException
from fastapi.testclient import TestClient
from fastapi_users.db import SQLAlchemyUserDatabase
from fastapi_users.jwt import generate_jwt
from fastapi_users.password import PasswordHelper
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlmodel import select

from hexgate_api.features.auth.service import (
    UserManager,
    UserUpdate,
    _session_secret,
    get_jwt_strategy,
)
from hexgate_api.features.members.service import remove_member
from hexgate_api.features.orgs import service as orgs_service
from hexgate_api.features.orgs.service import create_org
from hexgate_api.features.sso import exchange as exchange_mod
from hexgate_api.features.sso.jwks import JwksCache, get_jwks
from hexgate_api.features.sso.service import issuer_key
from hexgate_api.main import app, create_app
from hexgate_api.models import (
    ApiKey,
    OAuthAccount,
    OAuthAuthorizationCode,
    OAuthRefreshToken,
    OrganizationMember,
    SsoConnection,
    SsoDomain,
    SsoHandoffJti,
    User,
    as_utc,
    utcnow,
)
from tests.features.sso.conftest import (
    add_connection,
    ed25519_jwk,
    put_saml,
    AUTH_ISSUER,
    ISSUER,
    MEMBER_ID,
    ORIGIN,
    OWNER_ID,
)
from tests.features.sso.saml_metadata import ENTITY_ID

KID = "test-key"
_KEY = Ed25519PrivateKey.generate()
PROVIDER = "sso_acmeacmeacme"
GLOBEX_ISSUER = "https://idp.globex.example"
GLOBEX_PROVIDER = "sso_globexglobex"
EXCHANGE = "/v1/auth/sso/exchange"
DISCOVER = "/v1/auth/sso/discover"


def handoff(
    *, key=_KEY, alg="EdDSA", kid=KID, drop: tuple[str, ...] = (), **claims
) -> str:
    now = int(time.time())
    payload = {
        "iss": AUTH_ISSUER,
        "aud": "hexgate-platform-api:sso",
        "iat": now,
        "exp": now + 60,
        "jti": str(uuid.uuid4()),
        "provider_id": PROVIDER,
        "idp_iss": ISSUER,
        "idp_sub": "sub-zoe",
        "email": "zoe@acme.example",
        "email_verified": True,
        **claims,
    }
    for name in drop:
        del payload[name]
    return jwt.encode(payload, key, algorithm=alg, headers={"kid": kid})


async def _globex(factory, verified: str = "globex.example") -> str:
    """A second org, globex, whose connection verified ``verified``."""
    async with factory() as s:
        org = await create_org(
            s,
            name="globex",
            slug="globex",
            owner_user_id=OWNER_ID,
            created_by_user_id=OWNER_ID,
        )
    await add_connection(
        factory, org.id, GLOBEX_PROVIDER, GLOBEX_ISSUER, {verified: True}
    )
    return org.id


@pytest.fixture
async def sso(factory, client) -> TestClient:
    """acme's connection, with acme.example verified and pending.example not."""
    await add_connection(
        factory,
        factory.org_id,
        PROVIDER,
        ISSUER,
        {"acme.example": True, "pending.example": False},
    )

    async def serve(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [ed25519_jwk(_KEY.public_key(), KID)]})

    app.dependency_overrides[get_jwks] = lambda: JwksCache(
        "http://auth:3000/api/auth/jwks", transport=httpx.MockTransport(serve)
    )
    return client


def post(client: TestClient, token: str, **headers) -> httpx.Response:
    return client.post(EXCHANGE, json={"token": token}, headers={**ORIGIN, **headers})


def refused(response: httpx.Response, code: str) -> None:
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == {"code": code}
    assert "set-cookie" not in response.headers


async def _rows(factory, model, *where) -> list:
    async with factory() as s:
        return list((await s.exec(select(model).where(*where))).all())


async def _user(factory, email: str) -> User | None:
    rows = await _rows(factory, User, User.email == email)
    return rows[0] if rows else None


async def _memberships(factory, user_id: str) -> dict[str, str]:
    rows = await _rows(
        factory, OrganizationMember, OrganizationMember.user_id == user_id
    )
    return {row.org_id: row.role for row in rows}


async def _nothing_written(factory) -> None:
    assert await _rows(factory, OAuthAccount) == []


# --- exchange: the happy path -------------------------------------------------


async def test_exchange_happy_path(sso, factory) -> None:
    response = post(sso, handoff())

    assert response.status_code == 204, response.text
    user = await _user(factory, "zoe@acme.example")
    assert user is not None and user.is_verified
    [account] = await _rows(factory, OAuthAccount)
    assert account.user_id == user.id
    assert account.oauth_name == f"sso:{issuer_key(ISSUER)}"
    assert account.account_id == "sub-zoe"
    assert account.access_token == ""
    memberships = await _memberships(factory, user.id)
    assert memberships[factory.org_id] == "member"
    # And a personal org, as for every user.
    assert len(memberships) == 2


async def test_exchange_sets_an_8h_session_cookie(sso, factory) -> None:
    response = post(sso, handoff())

    cookie = response.headers["set-cookie"]
    assert cookie.startswith("hexgate_session=")
    assert "Max-Age=28800" in cookie
    assert "HttpOnly" in cookie
    token = cookie.split(";", 1)[0].split("=", 1)[1]
    claims = jwt.decode(token, options={"verify_signature": False})
    assert claims["exp"] - int(time.time()) == pytest.approx(28800, abs=5)
    # The cookie is a working session.
    assert sso.get("/v1/users/me").json()["email"] == "zoe@acme.example"


async def test_when_ttl_setting_changed_then_cookie_follows(sso, monkeypatch) -> None:
    monkeypatch.setenv("HEXGATE_SSO_SESSION_TTL_SECONDS", "600")
    exchange_mod.get_settings.cache_clear()
    response = post(sso, handoff())
    assert "Max-Age=600" in response.headers["set-cookie"]


async def test_when_subdomain_of_a_verified_domain_then_admitted(sso, factory) -> None:
    response = post(sso, handoff(email="eu-bob@eu.acme.example"))
    assert response.status_code == 204
    user = await _user(factory, "eu-bob@eu.acme.example")
    assert factory.org_id in await _memberships(factory, user.id)


async def test_when_email_mixed_case_then_stored_lowercase(sso, factory) -> None:
    assert post(sso, handoff(email="Zoe@ACME.example")).status_code == 204
    assert await _user(factory, "zoe@acme.example") is not None


# --- admission ----------------------------------------------------------------


async def test_when_email_domain_not_verified_for_connection_then_refused(
    sso, factory
) -> None:
    # acme's IdP asserts a globex address. globex has verified
    # globex.example itself, and acme has only claimed pending.example.
    await _globex(factory)
    for email in (
        "zed@globex.example",
        "zed@pending.example",
        "zed@other.example",
        "zed@notacme.example",
        "zed@acme.example.evil.example",
        "not-an-email",
        "zed@com",
    ):
        refused(post(sso, handoff(email=email)), "sso_domain_not_allowed")
    await _nothing_written(factory)
    assert await _user(factory, "zed@globex.example") is None


async def test_when_another_orgs_idp_asserts_our_domain_then_refused(
    sso, factory
) -> None:
    # globex's IdP, signing in an acme.example address: acme verified it.
    await _globex(factory)
    token = handoff(
        provider_id=GLOBEX_PROVIDER, idp_iss=GLOBEX_ISSUER, email="z@acme.example"
    )
    refused(post(sso, token), "sso_domain_not_allowed")


# --- linking an existing user ---------------------------------------------------


async def test_when_existing_password_user_and_email_verified_then_linked(
    sso, factory
) -> None:
    async with factory() as s:
        s.add(User(id="u-carol", email="carol@acme.example", hashed_password="x"))
        await s.commit()

    response = post(sso, handoff(email="carol@acme.example", idp_sub="sub-carol"))

    assert response.status_code == 204
    [account] = await _rows(factory, OAuthAccount)
    assert (account.user_id, account.account_id) == ("u-carol", "sub-carol")
    memberships = await _memberships(factory, "u-carol")
    assert memberships[factory.org_id] == "member"
    assert len(memberships) == 2  # and the personal org she did not have


async def test_when_existing_user_and_email_not_verified_then_refused(
    sso, factory
) -> None:
    async with factory() as s:
        s.add(User(id="u-carol", email="carol@acme.example", hashed_password="x"))
        await s.commit()

    response = post(sso, handoff(email="carol@acme.example", email_verified=False))

    refused(response, "sso_link_needs_verified_email")
    await _nothing_written(factory)
    assert await _memberships(factory, "u-carol") == {}


# Even the same subject is another identity: it comes from another IdP.
@pytest.mark.parametrize("name_id", ["name-id-zoe", "sub-zoe"])
async def test_when_connection_moves_from_oidc_to_saml_then_linked_user_refused(
    sso, factory, url, name_id
) -> None:
    # SAML never says an email is verified, so it cannot link by email either.
    assert post(sso, handoff()).status_code == 204
    [linked] = await _rows(factory, OAuthAccount)
    sso.cookies.clear()
    moved = put_saml(sso, url, domains=["acme.example"])
    assert moved.status_code == 200, moved.text
    assert moved.json()["domains"][0]["verified_at"] is not None

    response = post(
        sso, handoff(idp_iss=ENTITY_ID, idp_sub=name_id, email_verified=False)
    )

    refused(response, "sso_link_needs_verified_email")
    [account] = await _rows(factory, OAuthAccount)
    assert (account.id, account.account_id) == (linked.id, "sub-zoe")


async def test_when_new_user_and_email_not_verified_then_created(sso, factory) -> None:
    # Nothing to take over: no account holds the address yet.
    assert post(sso, handoff(email_verified=False)).status_code == 204
    assert await _user(factory, "zoe@acme.example") is not None


async def test_when_existing_member_links_then_role_kept(sso, factory) -> None:
    async with factory() as s:
        owner = await s.get(User, OWNER_ID)
    response = post(sso, handoff(email=owner.email, idp_sub="sub-owner"))
    assert response.status_code == 204
    assert (await _memberships(factory, OWNER_ID))[factory.org_id] == "owner"


def _squat(sso, email: str = "victim@acme.example") -> dict[str, str]:
    """Someone registers ``email``, without proving it, and stays signed in."""
    account = {"email": email, "password": "squatter-pw-1"}
    assert sso.post("/v1/auth/register", json=account).status_code == 201
    return _login(sso, email)


async def _verify_by_mail(sso, factory, email: str) -> None:
    """The mailbox's owner clicks the verification mail; no session needed."""
    user = await _user(factory, email)
    token = generate_jwt(
        {
            "sub": user.id,
            "email": email,
            "aud": UserManager.verification_token_audience,
        },
        _session_secret(),
        3600,
    )
    response = sso.post("/v1/auth/verify", json={"token": token})
    assert response.status_code == 200, response.text
    assert (await _user(factory, email)).is_verified


def _login(sso, email: str) -> dict[str, str]:
    form = {"username": email, "password": "squatter-pw-1"}
    response = sso.post("/v1/auth/cookie/login", data=form)
    assert response.status_code == 204, response.text
    return _session_of(sso, response)


def _session_of(sso, response) -> dict[str, str]:
    """The session cookie as a header, out of the client's shared jar."""
    sso.cookies.clear()
    return {"Cookie": response.headers["set-cookie"].split(";", 1)[0]}


def _me(sso, session: dict[str, str]) -> int:
    return sso.get("/v1/users/me", headers=session).status_code


@pytest.mark.parametrize("victim_clicked_the_verify_mail", [False, True])
async def test_when_existing_user_linked_then_squatter_locked_out(
    sso, factory, victim_clicked_the_verify_mail
) -> None:
    squatter = _squat(sso)
    if victim_clicked_the_verify_mail:
        await _verify_by_mail(sso, factory, "victim@acme.example")
    user = await _user(factory, "victim@acme.example")
    no_epoch = generate_jwt(
        {"sub": user.id, "aud": ["fastapi-users:auth"]}, _session_secret(), 3600
    )
    legacy = {"Cookie": f"hexgate_session={no_epoch}"}
    assert (_me(sso, squatter), _me(sso, legacy)) == (200, 200)

    response = post(sso, handoff(email="victim@acme.example"))

    assert response.status_code == 204, response.text
    victim = _session_of(sso, response)
    assert _me(sso, victim) == 200
    assert (_me(sso, squatter), _me(sso, legacy)) == (401, 401)
    form = {"username": "victim@acme.example", "password": "squatter-pw-1"}
    assert sso.post("/v1/auth/cookie/login", data=form).status_code == 400
    linked = await _user(factory, "victim@acme.example")
    assert linked.id == user.id and linked.is_verified
    assert factory.org_id in await _memberships(factory, user.id)


async def test_when_login_in_flight_during_link_then_its_session_refused(
    sso, factory
) -> None:
    # The login read the user, then hashes the password while the link commits.
    _squat(sso)
    read_before = await _user(factory, "victim@acme.example")
    assert post(sso, handoff(email="victim@acme.example")).status_code == 204
    sso.cookies.clear()

    token = await get_jwt_strategy().write_token(read_before)

    assert _me(sso, {"Cookie": f"hexgate_session={token}"}) == 401


async def test_when_profile_change_in_flight_during_link_then_refused(
    sso, factory
) -> None:
    # The change authenticated before the link commits, and writes after it.
    _squat(sso)
    async with factory() as s:
        user_db = SQLAlchemyUserDatabase(s, User, OAuthAccount)
        read_before = await user_db.get_by_email("victim@acme.example")
        assert post(sso, handoff(email="victim@acme.example")).status_code == 204

        # The password only: an email on a verified domain never changes.
        change = UserUpdate(password="squatter-pw-2")
        with pytest.raises(HTTPException) as refusal:
            await UserManager(user_db).update(change, read_before, safe=True)

    assert refusal.value.status_code == 409
    user = await _user(factory, "victim@acme.example")
    assert not PasswordHelper().verify_and_update(
        "squatter-pw-2", user.hashed_password
    )[0]


async def test_when_email_changed_before_link_locks_then_new_user_created(
    sso, factory, monkeypatch
) -> None:
    # The exchange finds the squatter by email; their email change commits
    # before the exchange locks the row.
    _squat(sso)
    squatter = await _user(factory, "victim@acme.example")
    find = SQLAlchemyUserDatabase.get_by_email

    async def find_then_move(self, email):
        found = await find(self, email)
        async with factory() as s:
            await s.exec(
                update(User)
                .where(User.id == squatter.id)
                .values(email="evil@x.example")
            )
            await s.commit()
        return found

    monkeypatch.setattr(SQLAlchemyUserDatabase, "get_by_email", find_then_move)
    assert post(sso, handoff(email="victim@acme.example")).status_code == 204

    victim = await _user(factory, "victim@acme.example")
    assert victim.id != squatter.id
    assert await _rows(factory, OAuthAccount, OAuthAccount.user_id == squatter.id) == []
    assert factory.org_id not in await _memberships(factory, squatter.id)


@pytest.mark.parametrize("verified", [False, True])
async def test_when_existing_user_linked_then_other_sign_ins_cut_and_api_keys_kept(
    sso, factory, verified
) -> None:
    # A Google user who then changed their email to the victim's, with an API
    # key, an MCP login and a consent whose code is not redeemed yet.
    _squat(sso)
    if verified:
        await _verify_by_mail(sso, factory, "victim@acme.example")
    user = await _user(factory, "victim@acme.example")
    grant = {
        "user_id": user.id,
        "client_id": "https://client.example/meta.json",
        "scopes_csv": "policy:read",
        "projects_csv": "p-1",
        "resource": "https://mcp.example",
        "expires_at": utcnow() + timedelta(days=1),
    }
    async with factory() as s:
        s.add(
            OAuthAccount(
                user_id=user.id,
                oauth_name="google",
                account_id="g-squatter",
                account_email="squatter@evil.example",
                access_token="t",
            )
        )
        s.add(
            ApiKey(
                id="k-1",
                project_id="p-1",
                name="k-1",
                prefix="fty_live",
                secret="fty_live_p-1_k-1",
                scopes_csv="read",
                owner_user_id=user.id,
            )
        )
        s.add(
            OAuthRefreshToken(
                family_id="f-1", token_hash="h-1", client_name="client", **grant
            )
        )
        s.add(
            OAuthAuthorizationCode(
                code_hash="c-1",
                redirect_uri="https://client.example/cb",
                code_challenge="x",
                **grant,
            )
        )
        await s.commit()

    assert post(sso, handoff(email="victim@acme.example")).status_code == 204

    [account] = await _rows(factory, OAuthAccount)
    assert account.oauth_name == f"sso:{issuer_key(ISSUER)}"
    [key] = await _rows(factory, ApiKey)
    assert (key.revoked_at, key.secret) == (None, "fty_live_p-1_k-1")
    [login] = await _rows(factory, OAuthRefreshToken)
    assert login.revoked_at is not None
    [code] = await _rows(factory, OAuthAuthorizationCode)
    assert code.used_at is not None and code.replayed_at is not None


async def test_when_user_created_from_unverified_email_then_owner_evicts_them(
    sso, factory
) -> None:
    # Mallory set their address at the IdP to the CEO's, who has no user yet.
    mallory = handoff(email="ceo@acme.example", idp_sub="m", email_verified=False)
    response = post(sso, mallory)
    assert response.status_code == 204
    session = _session_of(sso, response)
    created = await _user(factory, "ceo@acme.example")
    assert not created.is_verified
    assert _me(sso, session) == 200

    response = post(sso, handoff(email="ceo@acme.example", idp_sub="ceo"))

    assert response.status_code == 204
    ceo = _session_of(sso, response)
    assert (_me(sso, ceo), _me(sso, session)) == (200, 401)
    assert [a.account_id for a in await _rows(factory, OAuthAccount)] == ["ceo"]
    again = handoff(email="ceo@acme.example", idp_sub="m", email_verified=False)
    refused(post(sso, again), "sso_link_needs_verified_email")


async def test_when_returning_user_then_their_sign_ins_are_not_reset(
    sso, factory
) -> None:
    # Only the first link resets: a second sign-in keeps the first one's
    # session, and a Google account linked in between.
    _squat(sso, "carol@acme.example")
    first = _session_of(sso, post(sso, handoff(email="carol@acme.example")))
    linked = await _user(factory, "carol@acme.example")
    async with factory() as s:
        s.add(
            OAuthAccount(
                user_id=linked.id,
                oauth_name="google",
                account_id="g-carol",
                account_email="carol@acme.example",
                access_token="t",
            )
        )
        await s.commit()

    second = _session_of(sso, post(sso, handoff(email="carol@acme.example")))

    assert (_me(sso, first), _me(sso, second)) == (200, 200)
    user = await _user(factory, "carol@acme.example")
    assert (user.session_epoch, user.hashed_password) == (1, linked.hashed_password)
    assert len(await _rows(factory, OAuthAccount)) == 2


# --- returning users and removals ---------------------------------------------


async def test_when_returning_user_then_same_user_no_new_rows(sso, factory) -> None:
    assert post(sso, handoff()).status_code == 204
    assert post(sso, handoff()).status_code == 204
    assert len(await _rows(factory, User, User.email == "zoe@acme.example")) == 1
    assert len(await _rows(factory, OAuthAccount)) == 1


async def test_when_returning_user_removed_from_org_then_not_readded(
    sso, factory
) -> None:
    assert post(sso, handoff()).status_code == 204
    user = await _user(factory, "zoe@acme.example")
    async with factory() as s:
        await remove_member(
            s, org_id=factory.org_id, user_id=user.id, removed_by_user_id=OWNER_ID
        )

    assert post(sso, handoff()).status_code == 204
    assert factory.org_id not in await _memberships(factory, user.id)


async def test_when_removed_password_user_first_sso_sign_in_then_not_readded(
    sso, factory
) -> None:
    async with factory() as s:
        member = await s.get(User, MEMBER_ID)
        await remove_member(
            s, org_id=factory.org_id, user_id=MEMBER_ID, removed_by_user_id=OWNER_ID
        )

    response = post(sso, handoff(email=member.email, idp_sub="sub-member"))

    assert response.status_code == 204  # linked, signed in, but not a member
    assert factory.org_id not in await _memberships(factory, MEMBER_ID)


async def test_when_removed_member_changes_email_then_new_user_not_added(
    sso, factory
) -> None:
    async with factory() as s:
        member = await s.get(User, MEMBER_ID)
        address = member.email
        await remove_member(
            s, org_id=factory.org_id, user_id=MEMBER_ID, removed_by_user_id=OWNER_ID
        )
        member.email = "elsewhere@x.example"
        await s.commit()

    # Their IdP still vouches for the old address, which no user holds now.
    assert post(sso, handoff(email=address, idp_sub="sub-m")).status_code == 204
    again = await _user(factory, address)
    assert again.id != MEMBER_ID
    assert factory.org_id not in await _memberships(factory, again.id)


async def test_when_another_connection_presents_our_identity_then_refused(
    sso, factory
) -> None:
    # globex's owner names acme's issuer on their own connection, and their
    # IdP asserts zoe's subject with an address of globex's.
    assert post(sso, handoff()).status_code == 204
    zoe = await _user(factory, "zoe@acme.example")
    globex = await _globex(factory)
    async with factory() as s:
        [conn] = await s.exec(
            select(SsoConnection).where(SsoConnection.org_id == globex)
        )
        conn.issuer, conn.issuer_key = ISSUER, issuer_key(ISSUER)
        await s.commit()

    token = handoff(
        provider_id=GLOBEX_PROVIDER, idp_iss=ISSUER, email="mallory@globex.example"
    )
    sso.cookies.clear()
    refused(post(sso, token), "sso_invalid_token")
    assert globex not in await _memberships(factory, zoe.id)


async def test_when_the_company_renames_its_domain_then_linked_user_still_gets_in(
    sso, factory
) -> None:
    assert post(sso, handoff()).status_code == 204
    user = await _user(factory, "zoe@acme.example")
    async with factory() as s:
        [new] = await s.exec(
            select(SsoDomain).where(SsoDomain.domain == "pending.example")
        )
        new.verified_at = utcnow()
        await s.commit()
    renamed = "zoe@pending.example"

    assert post(sso, handoff(email=renamed)).status_code == 204

    [link] = await _rows(factory, OAuthAccount)
    assert (link.user_id, link.account_email) == (user.id, renamed)
    async with factory() as s:
        [old] = await s.exec(
            select(SsoDomain).where(SsoDomain.domain == "acme.example")
        )
        await s.delete(old)
        await s.commit()
    assert post(sso, handoff(email=renamed)).status_code == 204
    assert len(await _rows(factory, OAuthAccount)) == 1


async def test_when_the_connection_moved_to_another_org_then_linked_user_joins_it(
    sso, factory
) -> None:
    # Same IdP, so the same identity: without the join they would get a
    # session, no org and no error.
    assert post(sso, handoff()).status_code == 204
    user = await _user(factory, "zoe@acme.example")
    async with factory() as s:
        org = await create_org(
            s,
            name="acme-new",
            slug="acme-new",
            owner_user_id=OWNER_ID,
            created_by_user_id=OWNER_ID,
        )
        [conn] = await s.exec(select(SsoConnection))
        conn.org_id = org.id
        await s.commit()

    assert post(sso, handoff()).status_code == 204
    assert (await _memberships(factory, user.id))[org.id] == "member"


# --- the personal org -----------------------------------------------------------


async def _personal_orgs(factory, user_id: str) -> list[str]:
    roles = await _memberships(factory, user_id)
    return [org_id for org_id, role in roles.items() if role == "owner"]


@pytest.mark.parametrize("email_verified", [False, True])
async def test_when_personal_org_fails_then_signed_in_and_healed_at_the_next(
    sso, factory, monkeypatch, email_verified
) -> None:
    real = orgs_service._generate_unique_org_slug

    async def taken(session, base):
        return "acme"  # another org's: the insert violates the unique slug

    monkeypatch.setattr(orgs_service, "_generate_unique_org_slug", taken)
    response = post(sso, handoff(email_verified=email_verified))
    assert response.status_code == 204, response.text
    assert _me(sso, _session_of(sso, response)) == 200
    user = await _user(factory, "zoe@acme.example")
    assert await _memberships(factory, user.id) == {factory.org_id: "member"}

    monkeypatch.setattr(orgs_service, "_generate_unique_org_slug", real)
    for _ in range(2):
        assert post(sso, handoff(email_verified=email_verified)).status_code == 204
        assert len(await _personal_orgs(factory, user.id)) == 1


@pytest.mark.parametrize("org_fails", [False, True])
async def test_when_reset_during_the_personal_org_then_this_session_stays_ended(
    sso, factory, monkeypatch, org_fails
) -> None:
    # Mallory's sign-in is committed; the CEO's lands before her cookie is
    # written, and must end it: the cookie may not carry the new epoch.
    real = orgs_service._generate_unique_org_slug
    ceos = []

    async def ceo_first(session, base):
        monkeypatch.setattr(orgs_service, "_generate_unique_org_slug", real)
        ceo = post(sso, handoff(email="ceo@acme.example", idp_sub="ceo"))
        ceos.append(_session_of(sso, ceo))
        return "acme" if org_fails else await real(session, base)

    monkeypatch.setattr(orgs_service, "_generate_unique_org_slug", ceo_first)
    mallory = handoff(email="ceo@acme.example", idp_sub="m", email_verified=False)
    response = post(sso, mallory)

    assert _me(sso, ceos[0]) == 200
    assert response.status_code == 204, response.text
    assert _me(sso, _session_of(sso, response)) == 401


async def test_when_sign_in_stops_before_its_commit_then_no_user_is_left(
    sso, factory, monkeypatch
) -> None:
    # A user left without a link would be refused for good: this IdP does not
    # say the email is verified.
    join = exchange_mod.join_unless_removed

    async def stop(*args, **kwargs):
        raise HTTPException(503)

    monkeypatch.setattr(exchange_mod, "join_unless_removed", stop)
    assert post(sso, handoff(email_verified=False)).status_code == 503
    assert await _user(factory, "zoe@acme.example") is None

    monkeypatch.setattr(exchange_mod, "join_unless_removed", join)
    assert post(sso, handoff(email_verified=False)).status_code == 204


# --- identity key ---------------------------------------------------------------


async def test_when_same_sub_from_two_issuers_then_two_users(sso, factory) -> None:
    globex = await _globex(factory)
    assert post(sso, handoff(idp_sub="same")).status_code == 204
    token = handoff(
        provider_id=GLOBEX_PROVIDER,
        idp_iss=GLOBEX_ISSUER,
        idp_sub="same",
        email="zoe@globex.example",
    )
    assert post(sso, token).status_code == 204

    acme_user = await _user(factory, "zoe@acme.example")
    globex_user = await _user(factory, "zoe@globex.example")
    assert acme_user.id != globex_user.id
    assert globex in await _memberships(factory, globex_user.id)
    assert globex not in await _memberships(factory, acme_user.id)


@pytest.mark.parametrize(
    "claims",
    [
        {"idp_iss": "https://idp.evil.example"},
        {"provider_id": "sso_nonexistent0"},
    ],
    ids=["issuer-mismatch", "unknown-provider"],
)
async def test_when_token_names_a_wrong_connection_then_refused(
    sso, factory, claims
) -> None:
    refused(post(sso, handoff(**claims)), "sso_invalid_token")
    await _nothing_written(factory)
    assert await _user(factory, "zoe@acme.example") is None


# --- inactive users -------------------------------------------------------------


async def test_when_returning_user_inactive_then_refused(sso, factory) -> None:
    assert post(sso, handoff()).status_code == 204
    async with factory() as s:
        user = (
            await s.exec(select(User).where(User.email == "zoe@acme.example"))
        ).one()
        user.is_active = False
        s.add(user)
        await s.commit()

    refused(post(sso, handoff()), "sso_user_inactive")


async def test_when_linking_an_inactive_user_then_refused(sso, factory) -> None:
    async with factory() as s:
        s.add(User(id="u-carol", email="carol@acme.example", is_active=False))
        await s.commit()

    refused(post(sso, handoff(email="carol@acme.example")), "sso_user_inactive")
    await _nothing_written(factory)
    assert await _memberships(factory, "u-carol") == {}


# --- the token ------------------------------------------------------------------


def _hs256_with_public_key() -> str:
    # The classic confusion: the public key used as an HMAC secret.
    public = _KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    header = {"alg": "HS256", "kid": KID, "typ": "JWT"}
    # Every claim is right, so only the algorithm check can refuse it.
    payload = jwt.decode(handoff(), options={"verify_signature": False})
    signing = (
        jwt.utils.base64url_encode(json.dumps(header).encode()).decode()
        + "."
        + jwt.utils.base64url_encode(json.dumps(payload).encode()).decode()
    )
    signature = hmac.new(public, signing.encode(), hashlib.sha256).digest()
    return signing + "." + jwt.utils.base64url_encode(signature).decode()


def _alg_none() -> str:
    token = handoff()
    header = jwt.utils.base64url_encode(
        json.dumps({"alg": "none", "kid": KID}).encode()
    ).decode()
    _, payload, _ = token.split(".")
    return f"{header}.{payload}."


BAD_TOKENS = {
    "wrong-aud": lambda: handoff(aud="hexgate-platform-api"),
    "wrong-iss": lambda: handoff(iss="https://evil.example/api/auth"),
    "expired": lambda: handoff(exp=int(time.time()) - 31),
    "alg-none": _alg_none,
    "hs256-public-key": _hs256_with_public_key,
    "other-key": lambda: handoff(key=Ed25519PrivateKey.generate()),
    "unknown-kid": lambda: handoff(kid="other"),
    "no-kid": lambda: jwt.encode({"x": 1}, _KEY, algorithm="EdDSA"),
    "garbage": lambda: "not.a.jwt",
    "email-verified-string": lambda: handoff(email_verified="true"),
    "empty-sub": lambda: handoff(idp_sub=""),
    "numeric-email": lambda: handoff(email=7),
    **{
        f"missing-{claim}": (lambda claim=claim: handoff(drop=(claim,)))
        for claim in exchange_mod._REQUIRED
    },
}


@pytest.mark.parametrize("make", BAD_TOKENS.values(), ids=BAD_TOKENS.keys())
async def test_when_token_invalid_then_refused(sso, factory, make) -> None:
    refused(post(sso, make()), "sso_invalid_token")
    await _nothing_written(factory)


async def test_when_expired_within_leeway_then_accepted(sso) -> None:
    assert post(sso, handoff(exp=int(time.time()) - 20)).status_code == 204


async def test_when_jti_replayed_on_a_second_app_then_refused(sso, factory) -> None:
    token = handoff()
    assert post(sso, token).status_code == 204
    # A second API process sharing the database.
    other = create_app()
    other.dependency_overrides = dict(app.dependency_overrides)
    refused(post(TestClient(other), token), "sso_invalid_token")


async def test_when_token_refused_after_its_jti_then_jti_still_spent(
    sso, factory
) -> None:
    token = handoff(email="zed@other.example")
    refused(post(sso, token), "sso_domain_not_allowed")
    refused(post(sso, token), "sso_invalid_token")


async def test_when_jti_inserted_then_expired_ones_pruned(sso, factory) -> None:
    async with factory() as s:
        s.add(SsoHandoffJti(jti="old", expires_at=utcnow().replace(year=2000)))
        await s.commit()
    assert post(sso, handoff()).status_code == 204
    assert await _rows(factory, SsoHandoffJti, SsoHandoffJti.jti == "old") == []


async def test_jti_row_kept_until_exp_plus_leeway(sso, factory) -> None:
    exp = int(time.time()) + 60
    assert post(sso, handoff(exp=exp, jti="j1")).status_code == 204
    [row] = await _rows(factory, SsoHandoffJti)
    # SQLite hands back a naive datetime; the column is stored as UTC.
    assert int(as_utc(row.expires_at).timestamp()) == exp + exchange_mod.LEEWAY_SECONDS


# --- concurrency ------------------------------------------------------------------


async def test_when_first_attempt_races_then_retried_once(
    sso, factory, monkeypatch
) -> None:
    real = exchange_mod._sign_in
    calls = []

    async def racing(*args):
        calls.append(args)
        if len(calls) == 1:
            raise IntegrityError("insert", {}, Exception("duplicate"))
        return await real(*args)

    monkeypatch.setattr(exchange_mod, "_sign_in", racing)
    assert post(sso, handoff()).status_code == 204
    assert len(calls) == 2


@pytest.mark.parametrize("gap", ["before the email lookup", "before the lock"])
async def test_when_the_other_tab_linked_first_then_reset_once(
    sso, factory, monkeypatch, gap
) -> None:
    # The other tab's whole exchange runs after this one looked for the link.
    _squat(sso)
    find = SQLAlchemyUserDatabase.get_by_email
    others: list[dict[str, str]] = []

    async def find_with_other_tab(self, email):
        monkeypatch.setattr(SQLAlchemyUserDatabase, "get_by_email", find)
        found = await find(self, email) if gap == "before the lock" else None
        other = post(sso, handoff(email="victim@acme.example"))
        assert other.status_code == 204
        others.append(_session_of(sso, other))
        return found or await find(self, email)

    monkeypatch.setattr(SQLAlchemyUserDatabase, "get_by_email", find_with_other_tab)
    mine = _session_of(sso, post(sso, handoff(email="victim@acme.example")))

    assert (_me(sso, mine), _me(sso, others[0])) == (200, 200)
    assert (await _user(factory, "victim@acme.example")).session_epoch == 1
    assert len(await _rows(factory, OAuthAccount)) == 1


async def test_when_a_reset_deletes_the_link_mid_lookup_then_refused_not_500(
    sso, factory, monkeypatch
) -> None:
    mallory = {"email": "ceo@acme.example", "idp_sub": "m", "email_verified": False}
    assert post(sso, handoff(**mallory)).status_code == 204
    find = SQLAlchemyUserDatabase.get_by_oauth_account

    async def find_then_reset(self, *args):
        monkeypatch.setattr(SQLAlchemyUserDatabase, "get_by_oauth_account", find)
        found = await find(self, *args)
        ceo = handoff(email="ceo@acme.example", idp_sub="ceo")
        assert post(sso, ceo).status_code == 204
        await self.session.refresh(found, ["oauth_accounts"])
        return found

    monkeypatch.setattr(SQLAlchemyUserDatabase, "get_by_oauth_account", find_then_reset)
    sso.cookies.clear()
    response = post(sso, handoff(**mallory))
    refused(response, "sso_link_needs_verified_email")


async def test_when_the_other_tab_created_the_user_then_retry_finds_it(
    sso, factory, monkeypatch
) -> None:
    # The other tab's whole sign-in lands between this one's lookup and write.
    real_create = exchange_mod._create_user
    other_tab_token = handoff()

    async def other_tab_first(user_db, email):
        monkeypatch.setattr(exchange_mod, "_create_user", real_create)
        assert post(sso, other_tab_token).status_code == 204
        return await real_create(user_db, email)

    monkeypatch.setattr(exchange_mod, "_create_user", other_tab_first)
    assert post(sso, handoff()).status_code == 204
    assert len(await _rows(factory, User, User.email == "zoe@acme.example")) == 1
    assert len(await _rows(factory, OAuthAccount)) == 1


async def test_when_user_table_refuses_the_email_then_400(sso, factory) -> None:
    # The IdP's address is on acme.example but not one the user table accepts.
    refused(post(sso, handoff(email="a..b@acme.example")), "sso_invalid_token")
    await _nothing_written(factory)
    assert await _rows(factory, User, User.email == "a..b@acme.example") == []


# The mixed-case one passes the unique index, so only the lookup stops a twin.
@pytest.mark.parametrize("stored", ["a@münchen.example", "A@münchen.example"])
async def test_when_email_collides_on_every_attempt_then_400(
    sso, factory, stored
) -> None:
    # Stored in Unicode; the IdP asserts the punycode form, which the user
    # table normalises back onto the stored user.
    async with factory() as s:
        [conn] = await s.exec(select(SsoConnection))
        s.add(
            SsoDomain(
                connection_id=conn.id,
                domain="xn--mnchen-3ya.example",
                verification_token="t",
                verified_at=utcnow(),
            )
        )
        s.add(User(id="u-m", email=stored, hashed_password="x"))
        await s.commit()

    response = post(sso, handoff(email="a@xn--mnchen-3ya.example"))

    refused(response, "sso_invalid_token")
    await _nothing_written(factory)
    assert await _memberships(factory, "u-m") == {}


# --- the route ------------------------------------------------------------------


async def test_when_exchange_from_another_origin_then_403(sso, factory) -> None:
    response = sso.post(
        EXCHANGE, json={"token": handoff()}, headers={"Origin": "https://evil.example"}
    )
    assert response.status_code == 403
    assert await _rows(factory, SsoHandoffJti) == []


# --- discover -------------------------------------------------------------------


async def test_discover_happy_path(sso) -> None:
    response = sso.get(DISCOVER, params={"email": "zoe@acme.example"})
    assert response.status_code == 200
    assert response.json() == {"provider_id": PROVIDER}


async def test_when_discover_exact_and_parent_verified_then_exact_wins(
    sso, factory
) -> None:
    await _globex(factory, verified="eu.acme.example")
    eu = sso.get(DISCOVER, params={"email": "a@EU.acme.example"})
    assert eu.json() == {"provider_id": GLOBEX_PROVIDER}
    deeper = sso.get(DISCOVER, params={"email": "a@x.eu.acme.example"})
    assert deeper.json() == {"provider_id": GLOBEX_PROVIDER}
    parent = sso.get(DISCOVER, params={"email": "a@us.acme.example"})
    assert parent.json() == {"provider_id": PROVIDER}


@pytest.mark.parametrize(
    "email",
    ["a@pending.example", "a@unknown.example", "a@example", "no-at-sign", "a@"],
)
async def test_when_discover_not_verified_or_unknown_then_404(sso, email) -> None:
    assert sso.get(DISCOVER, params={"email": email}).status_code == 404


async def test_when_discover_provider_has_verified_domain_then_200(sso) -> None:
    response = sso.get(DISCOVER, params={"provider_id": PROVIDER})
    assert response.status_code == 200
    assert response.json() == {"provider_id": PROVIDER}


async def test_when_discover_provider_has_no_verified_domain_then_404(
    sso, factory
) -> None:
    # A self-registered org pointing at its own IdP, its domain only claimed.
    async with factory() as s:
        org = await create_org(
            s,
            name="evil",
            slug="evil",
            owner_user_id=OWNER_ID,
            created_by_user_id=OWNER_ID,
        )
    evil = "sso_evilevilevil"
    await add_connection(
        factory, org.id, evil, "https://idp.evil.example", {"evil.example": False}
    )
    for provider_id in (evil, "sso_nonexistent0", ""):
        response = sso.get(DISCOVER, params={"provider_id": provider_id})
        assert response.status_code == 404, provider_id


@pytest.mark.parametrize(
    "params", [{}, {"email": "zoe@acme.example", "provider_id": PROVIDER}]
)
async def test_when_discover_without_exactly_one_param_then_422(sso, params) -> None:
    # The dashboard probes the bare route: any answer but 404 means SSO is on.
    assert sso.get(DISCOVER, params=params).status_code == 422


async def test_when_sso_disabled_then_sign_in_routes_404(sso, monkeypatch) -> None:
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    exchange_mod.get_settings.cache_clear()
    assert sso.get(DISCOVER, params={"email": "zoe@acme.example"}).status_code == 404
    response = sso.post(EXCHANGE, content=b"{not json", headers=ORIGIN)
    assert response.status_code == 404
