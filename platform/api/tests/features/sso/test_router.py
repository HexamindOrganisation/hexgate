"""The owner's SSO connection routes, through the app, against a fake auth.

The fake auth answers its internal routes as ``platform/auth`` does: GET
200/404, PUT 204 or 400 ``secret_required`` (a new provider, or a changed
issuer, client id or token endpoint, without a secret), DELETE 204/404.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from dataclasses import dataclass, field

import httpx
import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool
from sqlmodel import SQLModel, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_ADMIN, ROLE_MEMBER
from hexgate_api.core import keystore as keystore_mod
from hexgate_api.core.db import get_session
from hexgate_api.core.keystore import FileKeyStore
from hexgate_api.features.orgs.service import create_org
from hexgate_api.features.sso.auth_client import AuthClient, get_auth_client
from hexgate_api.features.sso.service import issuer_key
from hexgate_api.main import app
from hexgate_api.models import OrganizationMember, SsoConnection, User
from hexgate_api.settings import get_settings
from tests.features.sso.conftest import ISSUER, discovery_document

DASHBOARD = "https://app.example"
AUTH_ISSUER = f"{DASHBOARD}/api/auth"
TOKEN = "internal-token"
SECRET = "s3cret-value"
ENV = {
    "HEXGATE_SSO_ENABLED": "1",
    "HEXGATE_DASHBOARD_URL": DASHBOARD,
    "HEXGATE_AUTH_ISSUER": AUTH_ISSUER,
    "HEXGATE_AUTH_INTERNAL_TOKEN": TOKEN,
}
OWNER_ID = "00000000-0000-0000-0000-0000000005a1"
ADMIN_ID = "00000000-0000-0000-0000-0000000005a2"
MEMBER_ID = "00000000-0000-0000-0000-0000000005a3"
ORIGIN = {"Origin": DASHBOARD}


@dataclass
class FakeAuth:
    providers: dict[str, dict] = field(default_factory=dict)
    requests: list[httpx.Request] = field(default_factory=list)
    # "up", "down" (connection refused) or an HTTP status to answer everything with.
    mode: str | int = "up"

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.mode == "down":
            raise httpx.ConnectError("refused", request=request)
        if isinstance(self.mode, int):
            return httpx.Response(self.mode)
        if request.headers.get("Authorization") != f"Bearer {TOKEN}":
            return httpx.Response(401)
        provider_id = request.url.path.rsplit("/", 1)[1]
        stored = self.providers.get(provider_id)
        if request.method == "GET":
            return httpx.Response(200 if stored else 404)
        if request.method == "DELETE":
            return httpx.Response(204 if self.providers.pop(provider_id, None) else 404)
        body = json.loads(request.content)
        same_client = stored is not None and all(
            stored[k] == body[k] for k in ("issuer", "clientId", "tokenEndpoint")
        )
        secret = body.get("clientSecret") or (
            stored["clientSecret"] if same_client else None
        )
        if not secret:
            return httpx.Response(400, json={"code": "secret_required"})
        self.providers[provider_id] = {**body, "clientSecret": secret}
        return httpx.Response(204)

    def calls(self, method: str) -> list[httpx.Request]:
        return [r for r in self.requests if r.method == method]


@pytest_asyncio.fixture
async def factory():
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with factory() as seed:
        for user_id in (OWNER_ID, ADMIN_ID, MEMBER_ID):
            seed.add(User(id=user_id, email=f"{user_id}@acme.example"))
        await seed.commit()
        org = await create_org(
            seed,
            name="acme",
            slug="acme",
            owner_user_id=OWNER_ID,
            created_by_user_id=OWNER_ID,
        )
        seed.add(OrganizationMember(user_id=ADMIN_ID, org_id=org.id, role=ROLE_ADMIN))
        seed.add(OrganizationMember(user_id=MEMBER_ID, org_id=org.id, role=ROLE_MEMBER))
        await seed.commit()
        factory.org_id = org.id
    yield factory
    await engine.dispose()


@pytest.fixture
def auth() -> FakeAuth:
    return FakeAuth()


@pytest.fixture
def client(factory, auth, idp, tmp_path, monkeypatch) -> Iterator[TestClient]:
    keys = FileKeyStore(base_dir=tmp_path / "keystore")
    keys.ensure_keypair()
    monkeypatch.setattr(keystore_mod, "keystore", keys)
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("HEXGATE_SSO_ALLOW_HTTP_ISSUER", raising=False)
    get_settings.cache_clear()

    async def override_session():
        async with factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_session
    app.dependency_overrides[get_auth_client] = lambda: AuthClient(
        "http://auth:3000", TOKEN, transport=httpx.MockTransport(auth.handle)
    )
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()
        get_settings.cache_clear()


@pytest.fixture
def url(factory) -> str:
    return f"/v1/orgs/{factory.org_id}/sso"


def _as(user_id: str, **headers) -> dict[str, str]:
    return {"X-Dev-User": user_id, **headers}


def _put(client, url, user_id=OWNER_ID, **body):
    payload = {
        "issuer": ISSUER,
        "client_id": "hexgate",
        "client_secret": SECRET,
        **body,
    }
    payload = {k: v for k, v in payload.items() if v is not None}
    return client.put(url, json=payload, headers=_as(user_id, **ORIGIN))


async def _rows(factory) -> list[SsoConnection]:
    async with factory() as session:
        return list((await session.exec(select(SsoConnection))).all())


# --- create, read ----------------------------------------------------------


async def test_put_sso_happy_path(client, url, auth, factory):
    response = _put(client, url, domains=["acme.example"])

    assert response.status_code == 200, response.text
    [row] = await _rows(factory)
    assert re.fullmatch(r"sso_[A-Za-z0-9_-]{12}", row.provider_id)
    assert row.issuer_key == issuer_key(ISSUER)
    assert (row.protocol, row.client_id, row.org_id) == (
        "oidc",
        "hexgate",
        factory.org_id,
    )
    assert row.created_by_user_id == row.updated_by_user_id == OWNER_ID
    assert response.json() == {
        "protocol": "oidc",
        "issuer": ISSUER,
        "client_id": "hexgate",
        "redirect_uri": f"{AUTH_ISSUER}/sso/callback/{row.provider_id}",
        "scopes": ["openid", "email", "profile"],
        "enforced": False,
        "break_glass_user_id": None,
        "needs_secret": False,
        "domains": [],
    }
    [put] = auth.calls("PUT")
    assert put.url == f"http://auth:3000/internal/providers/{row.provider_id}"
    assert json.loads(put.content) == {
        "issuer": ISSUER,
        "clientId": "hexgate",
        "clientSecret": SECRET,
        "authorizationEndpoint": f"{ISSUER}/protocol/openid-connect/auth",
        "tokenEndpoint": f"{ISSUER}/protocol/openid-connect/token",
        "jwksEndpoint": f"{ISSUER}/protocol/openid-connect/certs",
        "domain": f"{row.provider_id}.sso.invalid",
    }


async def test_get_sso_happy_path(client, url):
    _put(client, url)

    response = client.get(url, headers=_as(OWNER_ID))

    assert response.status_code == 200
    assert response.json()["needs_secret"] is False
    assert SECRET not in response.text


async def test_when_auth_lost_the_provider_then_needs_secret(client, url, auth):
    _put(client, url)
    auth.providers.clear()

    assert client.get(url, headers=_as(OWNER_ID)).json()["needs_secret"] is True


async def test_when_no_connection_then_get_and_delete_404(client, url):
    assert client.get(url, headers=_as(OWNER_ID)).status_code == 404
    assert client.delete(url, headers=_as(OWNER_ID, **ORIGIN)).status_code == 404


# --- the secret ------------------------------------------------------------


async def test_when_created_without_secret_then_422_and_nothing_written(
    client, url, auth, factory
):
    response = _put(client, url, client_secret=None)

    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "sso_secret_required"}
    assert await _rows(factory) == []
    assert auth.requests == []


@pytest.mark.parametrize(
    "change", [{"client_id": "other"}, {"issuer": "https://idp.acme.example/realms/b"}]
)
async def test_when_client_changes_without_secret_then_422(
    client, url, idp, factory, change
):
    _put(client, url)
    idp.document = discovery_document(issuer=change.get("issuer", ISSUER))

    response = _put(client, url, client_secret=None, **change)

    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "sso_secret_required"}
    [row] = await _rows(factory)
    assert (row.issuer, row.client_id) == (ISSUER, "hexgate")


async def test_when_same_client_without_secret_then_auth_keeps_it(client, url, auth):
    _put(client, url)

    response = _put(client, url, client_secret=None)

    assert response.status_code == 200
    assert "clientSecret" not in json.loads(auth.calls("PUT")[-1].content)
    assert next(iter(auth.providers.values()))["clientSecret"] == SECRET


async def test_when_rediscovery_moves_token_endpoint_without_secret_then_422(
    client, url, idp, factory
):
    _put(client, url)
    [before] = await _rows(factory)
    idp.document = discovery_document(token_endpoint=f"{ISSUER}/new-token")

    response = _put(client, url, client_secret=None)

    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "sso_secret_required"}
    [after] = await _rows(factory)
    assert after.updated_at == before.updated_at


async def test_when_rediscovery_moves_token_endpoint_with_secret_then_accepted(
    client, url, idp, auth
):
    _put(client, url)
    idp.document = discovery_document(token_endpoint=f"{ISSUER}/new-token")

    assert _put(client, url).status_code == 200
    assert next(iter(auth.providers.values()))["tokenEndpoint"] == f"{ISSUER}/new-token"


async def test_when_put_twice_then_one_row_and_same_provider(client, url, factory):
    first = _put(client, url).json()["redirect_uri"]
    second = _put(client, url, client_id="hexgate-2").json()

    [row] = await _rows(factory)
    assert second["redirect_uri"] == first
    assert row.client_id == "hexgate-2"


# --- discovery -------------------------------------------------------------


async def test_when_issuer_is_private_then_422_not_public(client, url, idp, factory):
    idp.hosts["idp.acme.example"] = ["10.0.0.5"]

    response = _put(client, url)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_issuer_not_public"
    assert await _rows(factory) == []


async def test_when_document_issuer_mismatches_then_422_discovery_failed(
    client, url, idp, auth
):
    idp.document = discovery_document(issuer="https://evil.example")

    response = _put(client, url)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_discovery_failed"
    assert auth.requests == []


# --- auth unavailable ------------------------------------------------------


@pytest.mark.parametrize("mode", ["down", 401, 500])
async def test_when_auth_unavailable_then_get_503_never_needs_secret(
    client, url, auth, mode
):
    _put(client, url)
    auth.mode = mode

    response = client.get(url, headers=_as(OWNER_ID))

    assert response.status_code == 503
    assert response.json()["detail"] == {"code": "sso_auth_unavailable"}


@pytest.mark.parametrize("mode", ["down", 401, 500])
async def test_when_auth_unavailable_then_put_503_and_no_rows(
    client, url, auth, factory, mode
):
    auth.mode = mode

    response = _put(client, url)

    assert response.status_code == 503
    assert await _rows(factory) == []


async def test_when_auth_down_then_update_503_and_row_unchanged(
    client, url, auth, factory
):
    _put(client, url)
    auth.mode = "down"

    assert _put(client, url, client_id="other").status_code == 503
    [row] = await _rows(factory)
    assert row.client_id == "hexgate"


# --- delete ----------------------------------------------------------------


async def test_delete_sso_happy_path(client, url, auth, factory):
    _put(client, url)

    response = client.delete(url, headers=_as(OWNER_ID, **ORIGIN))

    assert response.status_code == 204
    assert await _rows(factory) == []
    assert auth.providers == {}


async def test_when_auth_has_no_provider_then_delete_still_204(
    client, url, auth, factory
):
    _put(client, url)
    auth.providers.clear()

    assert client.delete(url, headers=_as(OWNER_ID, **ORIGIN)).status_code == 204
    assert await _rows(factory) == []


async def test_when_auth_down_then_delete_503_and_row_kept(client, url, auth, factory):
    _put(client, url)
    auth.mode = "down"

    response = client.delete(url, headers=_as(OWNER_ID, **ORIGIN))

    assert response.status_code == 503
    assert len(await _rows(factory)) == 1


# --- who may call ----------------------------------------------------------


@pytest.mark.parametrize("user_id", [ADMIN_ID, MEMBER_ID])
async def test_when_not_owner_then_403(client, url, factory, user_id):
    assert client.get(url, headers=_as(user_id)).status_code == 403
    assert _put(client, url, user_id=user_id).status_code == 403
    assert client.delete(url, headers=_as(user_id, **ORIGIN)).status_code == 403
    assert await _rows(factory) == []


async def test_when_put_or_delete_without_dashboard_origin_then_403(
    client, url, factory
):
    body = {"issuer": ISSUER, "client_id": "hexgate", "client_secret": SECRET}
    assert client.put(url, json=body, headers=_as(OWNER_ID)).status_code == 403
    _put(client, url)
    assert (
        client.delete(
            url, headers=_as(OWNER_ID, Origin="https://evil.example")
        ).status_code
        == 403
    )
    assert len(await _rows(factory)) == 1


async def test_when_unauthenticated_then_401(client, url):
    assert client.get(url).status_code == 401


async def test_when_sso_disabled_then_every_route_404(client, url, auth, monkeypatch):
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()

    # Before any other check: no session, no Origin.
    assert client.get(url).status_code == 404
    assert client.put(url, json={}).status_code == 404
    assert client.delete(url).status_code == 404
    assert _put(client, url).status_code == 404
    assert auth.requests == []


async def test_when_sso_disabled_then_malformed_put_body_is_404(
    client, url, monkeypatch
):
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()

    response = client.put(
        url,
        content=b"{not json",
        headers=_as(OWNER_ID, **ORIGIN, **{"Content-Type": "application/json"}),
    )

    assert response.status_code == 404


async def test_when_unauthenticated_then_put_and_delete_401(client, url, factory, auth):
    body = {"issuer": ISSUER, "client_id": "hexgate", "client_secret": SECRET}
    assert client.put(url, json=body, headers=ORIGIN).status_code == 401
    assert client.delete(url, headers=ORIGIN).status_code == 401
    assert await _rows(factory) == []
    assert auth.requests == []


async def test_when_an_endpoint_host_is_private_then_422_not_public(
    client, url, idp, auth, factory
):
    idp.hosts["internal.acme.example"] = ["10.1.2.3"]
    idp.document = discovery_document(token_endpoint="https://internal.acme.example/t")

    response = _put(client, url)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_issuer_not_public"
    assert auth.requests == []
    assert await _rows(factory) == []


async def test_when_token_endpoint_hides_a_host_behind_a_backslash_then_422(
    client, url, idp, auth
):
    idp.document = discovery_document(
        token_endpoint="https://10.0.0.5\\@idp.acme.example/t"
    )

    response = _put(client, url)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_issuer_not_public"
    assert auth.requests == []


async def test_when_create_commit_fails_then_auth_provider_deleted(
    client, url, auth, factory, monkeypatch
):
    async def failing_commit(self):
        raise RuntimeError("commit failed")

    monkeypatch.setattr(AsyncSession, "commit", failing_commit)

    with pytest.raises(RuntimeError, match="commit failed"):
        _put(client, url)

    assert [r.method for r in auth.requests] == ["PUT", "DELETE"]
    assert auth.providers == {}


async def test_when_update_commit_fails_then_auth_provider_kept(
    client, url, auth, monkeypatch
):
    _put(client, url)

    async def failing_commit(self):
        raise RuntimeError("commit failed")

    monkeypatch.setattr(AsyncSession, "commit", failing_commit)

    with pytest.raises(RuntimeError, match="commit failed"):
        _put(client, url, client_id="other")

    assert auth.calls("DELETE") == []
    assert len(auth.providers) == 1
