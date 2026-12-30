"""A fake IdP, a fake DNS and a fake auth for the SSO tests.

Discovery runs through the real SSRF guard; only ``_resolve`` (DNS) and
``_transport`` (the network) of ``client_metadata`` are replaced, so each
test states where a host resolves and what the issuer serves.

The fake auth answers its internal routes as ``platform/auth`` does: GET
200/404, PUT 204 or 400 ``secret_required`` (a new provider, or a changed
issuer, client id or token endpoint, without a secret; none is asked of a SAML provider), DELETE 204/404.
"""

from __future__ import annotations

import ipaddress
import json
from collections.abc import Iterator
from dataclasses import dataclass, field

import httpx
import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from jwt.algorithms import OKPAlgorithm
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool
from sqlmodel import SQLModel, select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.constants import ROLE_ADMIN, ROLE_MEMBER
from hexgate_api.core import keystore as keystore_mod
from hexgate_api.core.db import get_session
from hexgate_api.core.keystore import FileKeyStore
from hexgate_api.features.oauth import client_metadata
from hexgate_api.features.orgs.service import create_org
from hexgate_api.features.sso.auth_client import AuthClient, get_auth_client
from hexgate_api.main import app
from hexgate_api.features.sso.service import issuer_key
from hexgate_api.models import (
    OrganizationMember,
    SsoConnection,
    SsoDomain,
    User,
    utcnow,
)
from hexgate_api.settings import get_settings
from tests.features.sso.saml_metadata import metadata

ISSUER = "https://idp.acme.example/realms/acme"
PUBLIC_IP = "93.184.216.34"


def discovery_document(issuer: str = ISSUER, **overrides) -> dict:
    document = {
        "issuer": issuer,
        "authorization_endpoint": f"{issuer}/protocol/openid-connect/auth",
        "token_endpoint": f"{issuer}/protocol/openid-connect/token",
        "jwks_uri": f"{issuer}/protocol/openid-connect/certs",
        "userinfo_endpoint": f"{issuer}/protocol/openid-connect/userinfo",
    }
    document.update(overrides)
    return {key: value for key, value in document.items() if value is not None}


@dataclass
class FakeIdp:
    # host -> addresses; a host missing here does not resolve.
    hosts: dict[str, list[str]] = field(default_factory=dict)
    # Bytes are served as they are, anything else as JSON.
    document: dict | bytes = field(default_factory=discovery_document)
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)
    requests: list[httpx.Request] = field(default_factory=list)

    async def resolve(self, host: str):
        return [ipaddress.ip_address(a) for a in self.hosts.get(host, [])]

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        document = self.document
        body = (
            document if isinstance(document, bytes) else json.dumps(document).encode()
        )

        async def stream():
            yield body

        return httpx.Response(self.status, headers=self.headers, content=stream())


@pytest.fixture
def fresh_settings(monkeypatch) -> Iterator[None]:
    """The SSO fetches' settings, whatever the developer's own env sets."""
    monkeypatch.delenv("HEXGATE_SSO_ALLOW_HTTP_ISSUER", raising=False)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def idp(monkeypatch) -> FakeIdp:
    fake = FakeIdp(hosts={"idp.acme.example": [PUBLIC_IP]})
    monkeypatch.setattr(client_metadata, "_resolve", fake.resolve)
    monkeypatch.setattr(
        client_metadata, "_transport", lambda: httpx.MockTransport(fake.handle)
    )
    return fake


# --- the app, a fake auth, an org with an owner, an admin and a member ------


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
    # "up", "down" (connection refused), "refuses" (PUT answers 400
    # ``invalid_provider``) or an HTTP status to answer everything with.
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
        if self.mode == "refuses":
            return httpx.Response(400, json={"code": "invalid_provider"})
        if body.get("protocol") == "saml":
            self.providers[provider_id] = body
            return httpx.Response(204)
        same_client = stored is not None and all(
            stored.get(k) == body[k] for k in ("issuer", "clientId", "tokenEndpoint")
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


def as_user(user_id: str, **headers) -> dict[str, str]:
    return {"X-Dev-User": user_id, **headers}


def put_sso(client, url, user_id=OWNER_ID, **body):
    payload = {
        "issuer": ISSUER,
        "client_id": "hexgate",
        "client_secret": SECRET,
        "domains": [],
        **body,
    }
    payload = {k: v for k, v in payload.items() if v is not None}
    return client.put(url, json=payload, headers=as_user(user_id, **ORIGIN))


def put_saml(client, url, **body):
    payload = {"protocol": "saml", "domains": [], **body}
    if "metadata_url" not in body:
        payload.setdefault("metadata_xml", metadata())
    return client.put(url, json=payload, headers=as_user(OWNER_ID, **ORIGIN))


async def connection_rows(factory) -> list[SsoConnection]:
    async with factory() as session:
        return list((await session.exec(select(SsoConnection))).all())


async def domain_rows(factory) -> list[SsoDomain]:
    async with factory() as session:
        return list((await session.exec(select(SsoDomain))).all())


async def add_connection(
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


def ed25519_jwk(public_key, kid: str) -> dict:
    """A public key as auth's JWKS serves it."""
    return {**json.loads(OKPAlgorithm.to_jwk(public_key)), "kid": kid, "alg": "EdDSA"}
