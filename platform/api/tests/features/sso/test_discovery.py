"""Discovery: the endpoints it returns, and each URL it refuses."""

from __future__ import annotations

import pytest

from hexgate_api.features.oauth.client_metadata import NotPublicError, PublicFetchError
from hexgate_api.features.sso.discovery import Endpoints, discover
from hexgate_api.settings import get_settings
from tests.features.sso.conftest import ISSUER, discovery_document


@pytest.fixture(autouse=True)
def _fresh_settings(monkeypatch):
    monkeypatch.delenv("HEXGATE_SSO_ALLOW_HTTP_ISSUER", raising=False)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


async def test_discover_happy_path(idp):
    endpoints = await discover(ISSUER)

    assert endpoints == Endpoints(
        authorization=f"{ISSUER}/protocol/openid-connect/auth",
        token=f"{ISSUER}/protocol/openid-connect/token",
        jwks=f"{ISSUER}/protocol/openid-connect/certs",
    )
    [request] = idp.requests
    assert request.headers["Host"] == "idp.acme.example"
    assert request.url.path == "/realms/acme/.well-known/openid-configuration"


async def test_when_issuer_has_trailing_slash_then_one_slash_before_well_known(idp):
    idp.document = discovery_document(issuer=ISSUER + "/")

    await discover(ISSUER + "/")

    assert idp.requests[0].url.path == "/realms/acme/.well-known/openid-configuration"


async def test_when_document_names_another_issuer_then_refused(idp):
    idp.document = discovery_document(issuer="https://idp.acme.example/realms/other")

    with pytest.raises(PublicFetchError, match="different issuer"):
        await discover(ISSUER)


@pytest.mark.parametrize(
    "missing", ["authorization_endpoint", "token_endpoint", "jwks_uri"]
)
async def test_when_document_lacks_a_required_endpoint_then_refused(idp, missing):
    idp.document = discovery_document(**{missing: None})

    with pytest.raises(PublicFetchError, match=missing):
        await discover(ISSUER)


async def test_when_no_userinfo_endpoint_then_accepted(idp):
    idp.document = discovery_document(userinfo_endpoint=None)

    await discover(ISSUER)


async def test_when_issuer_answers_404_then_refused(idp):
    idp.status = 404

    with pytest.raises(PublicFetchError, match="HTTP 404"):
        await discover(ISSUER)


async def test_when_issuer_has_query_then_refused(idp):
    with pytest.raises(PublicFetchError, match="query"):
        await discover(ISSUER + "?x=1")
    assert idp.requests == []


@pytest.mark.parametrize(
    "issuer",
    [
        "http://idp.acme.example/realms/acme",
        # The concrete SSRF: the API's own ClickHouse on the compose network.
        "http://clickhouse:8123",
    ],
)
async def test_when_issuer_is_http_then_not_public(idp, issuer):
    with pytest.raises(NotPublicError, match="https"):
        await discover(issuer)
    assert idp.requests == []


@pytest.mark.parametrize("address", ["10.0.0.5", "127.0.0.1", "169.254.169.254"])
async def test_when_issuer_resolves_to_private_address_then_not_public(idp, address):
    idp.hosts["idp.acme.example"] = [address]

    with pytest.raises(NotPublicError, match="non-public"):
        await discover(ISSUER)
    assert idp.requests == []


@pytest.mark.parametrize(
    "key",
    ["authorization_endpoint", "token_endpoint", "jwks_uri", "userinfo_endpoint"],
)
async def test_when_an_endpoint_is_http_then_not_public(idp, key):
    idp.document = discovery_document(**{key: "http://idp.acme.example/x"})

    with pytest.raises(NotPublicError, match="https"):
        await discover(ISSUER)


@pytest.mark.parametrize(
    "key",
    ["authorization_endpoint", "token_endpoint", "jwks_uri", "userinfo_endpoint"],
)
async def test_when_an_endpoint_host_is_private_then_not_public(idp, key):
    idp.hosts["internal.acme.example"] = ["10.1.2.3"]
    idp.document = discovery_document(**{key: "https://internal.acme.example/x"})

    with pytest.raises(NotPublicError, match="non-public"):
        await discover(ISSUER)


async def test_when_an_endpoint_host_does_not_resolve_then_refused(idp):
    idp.document = discovery_document(token_endpoint="https://nowhere.example/t")

    with pytest.raises(PublicFetchError, match="did not resolve"):
        await discover(ISSUER)


async def test_when_http_issuer_allowed_then_private_http_issuer_accepted(
    idp, monkeypatch
):
    monkeypatch.setenv("HEXGATE_SSO_ALLOW_HTTP_ISSUER", "1")
    monkeypatch.setenv("HEXGATE_DASHBOARD_URL", "http://localhost:5173")
    get_settings.cache_clear()
    issuer = "http://keycloak:8080/realms/acme"
    idp.hosts["keycloak"] = ["172.18.0.4"]
    idp.document = discovery_document(issuer=issuer)

    endpoints = await discover(issuer)

    assert endpoints.token == f"{issuer}/protocol/openid-connect/token"


async def test_when_an_endpoint_lookup_hangs_then_refused(idp, monkeypatch):
    import asyncio

    from hexgate_api.features.sso import discovery

    resolve = idp.resolve

    async def hang_on_token_host(host):
        if host == "slow.example":
            await asyncio.sleep(10)
        return await resolve(host)

    monkeypatch.setattr(discovery, "TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(
        "hexgate_api.features.oauth.client_metadata._resolve", hang_on_token_host
    )
    idp.document = discovery_document(token_endpoint="https://slow.example/t")

    with pytest.raises(PublicFetchError, match="timed out"):
        await discover(ISSUER)


async def test_when_endpoints_share_hosts_then_each_host_resolved_once(
    idp, monkeypatch
):
    from hexgate_api.features.oauth import client_metadata

    lookups: list[str] = []
    resolve = idp.resolve

    async def counting(host):
        lookups.append(host)
        return await resolve(host)

    monkeypatch.setattr(client_metadata, "_resolve", counting)
    idp.hosts["keys.acme.example"] = ["93.184.216.35"]
    idp.document = discovery_document(
        jwks_uri="https://keys.acme.example/certs",
        userinfo_endpoint="https://keys.acme.example/userinfo",
    )

    await discover(ISSUER)

    assert sorted(lookups) == ["idp.acme.example", "keys.acme.example"]


@pytest.mark.parametrize(
    "endpoint",
    [
        # Python reads host idp.acme.example; Node's new URL() reads 10.0.0.5.
        "https://10.0.0.5\\@idp.acme.example/t",
        "https://idp.acme.example\\@10.0.0.5/t",
        "https://user@idp.acme.example/t",
        "https://%31%30.0.0.5/t",
        "https://idp.acme.example/a\\b",
    ],
)
async def test_when_an_endpoint_could_be_read_two_ways_then_refused(idp, endpoint):
    idp.document = discovery_document(token_endpoint=endpoint)

    with pytest.raises(NotPublicError, match="plain host"):
        await discover(ISSUER)


async def test_when_issuer_has_a_backslash_then_refused_unfetched(idp):
    with pytest.raises(NotPublicError, match="plain host"):
        await discover("https://10.0.0.5\\@idp.acme.example/realms/acme")
    assert idp.requests == []


async def test_when_issuer_has_a_port_then_endpoints_keep_it(idp):
    issuer = "https://idp.acme.example:8443/realms/acme"
    idp.document = discovery_document(issuer=issuer)

    endpoints = await discover(issuer)

    assert endpoints.jwks == f"{issuer}/protocol/openid-connect/certs"
