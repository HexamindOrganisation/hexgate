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

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
from jwt.algorithms import OKPAlgorithm
from sqlalchemy.exc import IntegrityError
from sqlmodel import select

from hexgate_api.features.auth.service import get_sso_jwt_strategy
from hexgate_api.features.members.service import remove_member
from hexgate_api.features.orgs.service import create_org
from hexgate_api.features.sso import exchange as exchange_mod
from hexgate_api.features.sso.jwks import JwksCache, get_jwks
from hexgate_api.features.sso.service import issuer_key
from hexgate_api.main import app, create_app
from hexgate_api.models import (
    OAuthAccount,
    OrganizationMember,
    SsoConnection,
    SsoDomain,
    SsoHandoffJti,
    User,
    as_utc,
    utcnow,
)
from tests.features.sso.conftest import AUTH_ISSUER, ISSUER, MEMBER_ID, ORIGIN, OWNER_ID

KID = "test-key"
_KEY = Ed25519PrivateKey.generate()
PROVIDER = "sso_acmeacmeacme"
GLOBEX_ISSUER = "https://idp.globex.example"
GLOBEX_PROVIDER = "sso_globexglobex"
EXCHANGE = "/v1/auth/sso/exchange"
DISCOVER = "/v1/auth/sso/discover"


def jwks_document() -> dict:
    public = json.loads(OKPAlgorithm.to_jwk(_KEY.public_key()))
    return {"keys": [{**public, "kid": KID, "alg": "EdDSA"}]}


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


async def _add_connection(
    factory, org_id: str, provider_id: str, issuer: str, domains: dict[str, bool]
) -> None:
    """A connection with ``domains`` (name -> verified)."""
    async with factory() as s:
        conn = SsoConnection(
            org_id=org_id,
            provider_id=provider_id,
            protocol="oidc",
            issuer=issuer,
            issuer_key=issuer_key(issuer),
            client_id="hexgate",
        )
        s.add(conn)
        await s.flush()
        for domain, verified in domains.items():
            s.add(
                SsoDomain(
                    connection_id=conn.id,
                    domain=domain,
                    verification_token="t",
                    verified_at=utcnow() if verified else None,
                )
            )
        await s.commit()


async def _globex(factory) -> str:
    async with factory() as s:
        org = await create_org(
            s,
            name="globex",
            slug="globex",
            owner_user_id=OWNER_ID,
            created_by_user_id=OWNER_ID,
        )
        return org.id


@pytest.fixture
async def sso(factory, client) -> TestClient:
    """acme's connection, with acme.example verified and pending.example not."""
    await _add_connection(
        factory,
        factory.org_id,
        PROVIDER,
        ISSUER,
        {"acme.example": True, "pending.example": False},
    )

    async def serve(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=jwks_document())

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


async def _nothing_written(factory, email: str) -> None:
    assert await _rows(factory, OAuthAccount) == []
    user = await _user(factory, email)
    if user is not None:  # an existing user keeps exactly what they had
        assert await _rows(factory, OAuthAccount, OAuthAccount.user_id == user.id) == []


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
    # UserManager.create gave them a personal org too, as for every user.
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
    user = await get_sso_jwt_strategy().read_token(token, _UserLookup(factory))
    assert user is not None and user.email == "zoe@acme.example"
    assert sso.get("/v1/users/me").json()["email"] == "zoe@acme.example"


class _UserLookup:
    """The slice of UserManager that ``JWTStrategy.read_token`` calls."""

    def __init__(self, factory):
        self.factory = factory

    def parse_id(self, value):
        return value

    async def get(self, user_id):
        async with self.factory() as s:
            return await s.get(User, user_id)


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
    globex = await _globex(factory)
    await _add_connection(
        factory, globex, GLOBEX_PROVIDER, GLOBEX_ISSUER, {"globex.example": True}
    )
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
    await _nothing_written(factory, "zed@globex.example")
    assert await _user(factory, "zed@globex.example") is None


async def test_when_another_orgs_idp_asserts_our_domain_then_refused(
    sso, factory
) -> None:
    # globex's IdP, signing in an acme.example address: acme verified it.
    globex = await _globex(factory)
    await _add_connection(
        factory, globex, GLOBEX_PROVIDER, GLOBEX_ISSUER, {"globex.example": True}
    )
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
    assert await _memberships(factory, "u-carol") == {factory.org_id: "member"}


async def test_when_existing_user_and_email_not_verified_then_refused(
    sso, factory
) -> None:
    async with factory() as s:
        s.add(User(id="u-carol", email="carol@acme.example", hashed_password="x"))
        await s.commit()

    response = post(sso, handoff(email="carol@acme.example", email_verified=False))

    refused(response, "sso_link_needs_verified_email")
    await _nothing_written(factory, "carol@acme.example")
    assert await _memberships(factory, "u-carol") == {}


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
    assert await _memberships(factory, MEMBER_ID) == {}


async def test_when_returning_user_left_org_without_removal_then_not_readded(
    sso, factory
) -> None:
    # Only a new link joins: a returning identity never re-joins on its own.
    assert post(sso, handoff()).status_code == 204
    user = await _user(factory, "zoe@acme.example")
    async with factory() as s:
        [row] = (
            await s.exec(
                select(OrganizationMember).where(
                    OrganizationMember.user_id == user.id,
                    OrganizationMember.org_id == factory.org_id,
                )
            )
        ).all()
        await s.delete(row)
        await s.commit()

    assert post(sso, handoff()).status_code == 204
    assert factory.org_id not in await _memberships(factory, user.id)


# --- identity key ---------------------------------------------------------------


async def test_when_same_sub_from_two_issuers_then_two_users(sso, factory) -> None:
    globex = await _globex(factory)
    await _add_connection(
        factory, globex, GLOBEX_PROVIDER, GLOBEX_ISSUER, {"globex.example": True}
    )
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
    await _nothing_written(factory, "zoe@acme.example")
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
    await _nothing_written(factory, "carol@acme.example")
    assert await _memberships(factory, "u-carol") == {}


# --- the token ------------------------------------------------------------------


def _hs256_with_public_key() -> str:
    # The classic confusion: the public key used as an HMAC secret.
    public = _KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    header = {"alg": "HS256", "kid": KID, "typ": "JWT"}
    now = int(time.time())
    payload = {"iss": AUTH_ISSUER, "aud": "hexgate-platform-api:sso", "exp": now + 60}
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
        for claim in (
            "iss",
            "aud",
            "exp",
            "iat",
            "jti",
            "provider_id",
            "idp_iss",
            "idp_sub",
            "email",
            "email_verified",
        )
    },
}


@pytest.mark.parametrize("make", BAD_TOKENS.values(), ids=BAD_TOKENS.keys())
async def test_when_token_invalid_then_refused(sso, factory, make) -> None:
    refused(post(sso, make()), "sso_invalid_token")
    await _nothing_written(factory, "zoe@acme.example")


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
    assert [row.jti for row in await _rows(factory, SsoHandoffJti)] != ["old"]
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
    globex = await _globex(factory)
    await _add_connection(
        factory, globex, GLOBEX_PROVIDER, GLOBEX_ISSUER, {"eu.acme.example": True}
    )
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


async def test_when_sso_disabled_then_sign_in_routes_404(sso, monkeypatch) -> None:
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    exchange_mod.get_settings.cache_clear()
    assert sso.get(DISCOVER, params={"email": "zoe@acme.example"}).status_code == 404
    response = sso.post(EXCHANGE, content=b"{not json", headers=ORIGIN)
    assert response.status_code == 404
