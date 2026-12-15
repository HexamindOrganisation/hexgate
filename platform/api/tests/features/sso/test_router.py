"""The owner's SSO connection routes, through the app, against a fake auth."""

from __future__ import annotations

import base64
import json
import re

import pytest
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.features.sso.service import issuer_key
from hexgate_api.models import SsoConnection, SsoDomain
from hexgate_api.settings import get_settings
from tests.features.sso.conftest import (
    ADMIN_ID,
    AUTH_ISSUER,
    ISSUER,
    MEMBER_ID,
    ORIGIN,
    OWNER_ID,
    SECRET,
    as_user,
    discovery_document,
    put_sso,
)


async def _domains(factory) -> list[SsoDomain]:
    async with factory() as session:
        return list((await session.exec(select(SsoDomain))).all())


async def _rows(factory) -> list[SsoConnection]:
    async with factory() as session:
        return list((await session.exec(select(SsoConnection))).all())


# --- create, read ----------------------------------------------------------


async def test_put_sso_happy_path(client, url, auth, factory):
    response = put_sso(client, url, domains=["acme.example"])

    assert response.status_code == 200, response.text
    [row] = await _rows(factory)
    [claim] = await _domains(factory)
    token = claim.verification_token
    assert len(base64.urlsafe_b64decode(token + "=")) == 32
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
        "domains": [
            {
                "domain": "acme.example",
                "txt_name": "_hexgate-verification.acme.example",
                "txt_value": f"hexgate-verification={token}",
                "verified_at": None,
            }
        ],
    }
    # Domains live only in platform-api: auth's provider gets a placeholder.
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
    put_sso(client, url)

    response = client.get(url, headers=as_user(OWNER_ID))

    assert response.status_code == 200
    assert response.json()["needs_secret"] is False
    assert SECRET not in response.text


async def test_when_auth_lost_the_provider_then_needs_secret(client, url, auth):
    put_sso(client, url)
    auth.providers.clear()

    assert client.get(url, headers=as_user(OWNER_ID)).json()["needs_secret"] is True


async def test_when_no_connection_then_get_and_delete_404(client, url):
    assert client.get(url, headers=as_user(OWNER_ID)).status_code == 404
    assert client.delete(url, headers=as_user(OWNER_ID, **ORIGIN)).status_code == 404


# --- the secret ------------------------------------------------------------


async def test_when_created_without_secret_then_422_and_nothing_written(
    client, url, auth, factory
):
    response = put_sso(client, url, client_secret=None)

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
    put_sso(client, url)
    idp.document = discovery_document(issuer=change.get("issuer", ISSUER))

    response = put_sso(client, url, client_secret=None, **change)

    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "sso_secret_required"}
    [row] = await _rows(factory)
    assert (row.issuer, row.client_id) == (ISSUER, "hexgate")


async def test_when_same_client_without_secret_then_auth_keeps_it(client, url, auth):
    put_sso(client, url)

    response = put_sso(client, url, client_secret=None)

    assert response.status_code == 200
    assert "clientSecret" not in json.loads(auth.calls("PUT")[-1].content)
    assert next(iter(auth.providers.values()))["clientSecret"] == SECRET


async def test_when_rediscovery_moves_token_endpoint_without_secret_then_422(
    client, url, idp, factory
):
    put_sso(client, url)
    [before] = await _rows(factory)
    idp.document = discovery_document(token_endpoint=f"{ISSUER}/new-token")

    response = put_sso(client, url, client_secret=None)

    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "sso_secret_required"}
    [after] = await _rows(factory)
    assert after.updated_at == before.updated_at


async def test_when_rediscovery_moves_token_endpoint_with_secret_then_accepted(
    client, url, idp, auth
):
    put_sso(client, url)
    idp.document = discovery_document(token_endpoint=f"{ISSUER}/new-token")

    assert put_sso(client, url).status_code == 200
    assert next(iter(auth.providers.values()))["tokenEndpoint"] == f"{ISSUER}/new-token"


async def test_when_put_twice_then_one_row_and_same_provider(client, url, factory):
    first = put_sso(client, url).json()["redirect_uri"]
    second = put_sso(client, url, client_id="hexgate-2").json()

    [row] = await _rows(factory)
    assert second["redirect_uri"] == first
    assert row.client_id == "hexgate-2"


# --- discovery -------------------------------------------------------------


async def test_when_issuer_is_private_then_422_not_public(client, url, idp, factory):
    idp.hosts["idp.acme.example"] = ["10.0.0.5"]

    response = put_sso(client, url)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_issuer_not_public"
    assert await _rows(factory) == []


async def test_when_document_issuer_mismatches_then_422_discovery_failed(
    client, url, idp, auth
):
    idp.document = discovery_document(issuer="https://evil.example")

    response = put_sso(client, url)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_discovery_failed"
    assert auth.requests == []


# --- auth unavailable ------------------------------------------------------


@pytest.mark.parametrize("mode", ["down", 401, 500])
async def test_when_auth_unavailable_then_get_503_never_needs_secret(
    client, url, auth, mode
):
    put_sso(client, url)
    auth.mode = mode

    response = client.get(url, headers=as_user(OWNER_ID))

    assert response.status_code == 503
    assert response.json()["detail"] == {"code": "sso_auth_unavailable"}


@pytest.mark.parametrize("mode", ["down", 401, 500])
async def test_when_auth_unavailable_then_put_503_and_no_rows(
    client, url, auth, factory, mode
):
    auth.mode = mode

    response = put_sso(client, url)

    assert response.status_code == 503
    assert await _rows(factory) == []


async def test_when_auth_down_then_update_503_and_row_unchanged(
    client, url, auth, factory
):
    put_sso(client, url)
    auth.mode = "down"

    assert put_sso(client, url, client_id="other").status_code == 503
    [row] = await _rows(factory)
    assert row.client_id == "hexgate"


# --- delete ----------------------------------------------------------------


async def test_delete_sso_happy_path(client, url, auth, factory):
    put_sso(client, url)

    response = client.delete(url, headers=as_user(OWNER_ID, **ORIGIN))

    assert response.status_code == 204
    assert await _rows(factory) == []
    assert auth.providers == {}


async def test_when_auth_has_no_provider_then_delete_still_204(
    client, url, auth, factory
):
    put_sso(client, url)
    auth.providers.clear()

    assert client.delete(url, headers=as_user(OWNER_ID, **ORIGIN)).status_code == 204
    assert await _rows(factory) == []


async def test_when_auth_down_then_delete_503_and_row_kept(client, url, auth, factory):
    put_sso(client, url)
    auth.mode = "down"

    response = client.delete(url, headers=as_user(OWNER_ID, **ORIGIN))

    assert response.status_code == 503
    assert len(await _rows(factory)) == 1


# --- who may call ----------------------------------------------------------


@pytest.mark.parametrize("user_id", [ADMIN_ID, MEMBER_ID])
async def test_when_not_owner_then_403(client, url, factory, user_id):
    assert client.get(url, headers=as_user(user_id)).status_code == 403
    assert put_sso(client, url, user_id=user_id).status_code == 403
    assert client.delete(url, headers=as_user(user_id, **ORIGIN)).status_code == 403
    assert await _rows(factory) == []


async def test_when_put_or_delete_without_dashboard_origin_then_403(
    client, url, factory
):
    body = {"issuer": ISSUER, "client_id": "hexgate", "client_secret": SECRET}
    assert client.put(url, json=body, headers=as_user(OWNER_ID)).status_code == 403
    put_sso(client, url)
    assert (
        client.delete(
            url, headers=as_user(OWNER_ID, Origin="https://evil.example")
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
    assert put_sso(client, url).status_code == 404
    assert auth.requests == []


async def test_when_sso_disabled_then_malformed_put_body_is_404(
    client, url, monkeypatch
):
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()

    response = client.put(
        url,
        content=b"{not json",
        headers=as_user(OWNER_ID, **ORIGIN, **{"Content-Type": "application/json"}),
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

    response = put_sso(client, url)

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

    response = put_sso(client, url)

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
        put_sso(client, url)

    assert [r.method for r in auth.requests] == ["PUT", "DELETE"]
    assert auth.providers == {}


async def test_when_update_commit_fails_then_auth_provider_kept(
    client, url, auth, monkeypatch
):
    put_sso(client, url)

    async def failing_commit(self):
        raise RuntimeError("commit failed")

    monkeypatch.setattr(AsyncSession, "commit", failing_commit)

    with pytest.raises(RuntimeError, match="commit failed"):
        put_sso(client, url, client_id="other")

    assert auth.calls("DELETE") == []
    assert len(auth.providers) == 1
