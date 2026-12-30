"""The owner's SAML connection, through the app, against a fake auth."""

from __future__ import annotations

import json

import pytest
from sqlmodel import select

from hexgate_api.features.sso.service import issuer_key
from hexgate_api.models import SsoConnection
from tests.features.sso.conftest import (
    AUTH_ISSUER,
    ISSUER,
    ORIGIN,
    OWNER_ID,
    as_user,
    put_sso,
)
from tests.features.sso.saml_metadata import (
    ENTITY_ID,
    SIGN_IN_URL,
    bare,
    certificate,
    idp_descriptor,
    key_descriptor,
    metadata,
    sso_service,
)


def put_saml(client, url, **body):
    payload = {"protocol": "saml", "domains": [], **body}
    if "metadata_url" not in body:
        payload.setdefault("metadata_xml", metadata())
    return client.put(url, json=payload, headers=as_user(OWNER_ID, **ORIGIN))


async def _row(factory) -> SsoConnection | None:
    async with factory() as session:
        return (await session.exec(select(SsoConnection))).one_or_none()


async def test_put_saml_happy_path(client, url, auth, factory):
    response = put_saml(client, url, domains=["acme.example"])

    assert response.status_code == 200, response.text
    row = await _row(factory)
    entity_id = f"{AUTH_ISSUER}/sso/saml2/sp/metadata/{row.provider_id}"
    assert (row.protocol, row.issuer, row.client_id) == ("saml", ENTITY_ID, entity_id)
    assert row.issuer_key == issuer_key(ENTITY_ID)
    read = response.json()
    assert [d["domain"] for d in read.pop("domains")] == ["acme.example"]
    assert read == {
        "protocol": "saml",
        "issuer": ENTITY_ID,
        "client_id": entity_id,
        "redirect_uri": f"{AUTH_ISSUER}/sso/saml2/sp/acs/{row.provider_id}",
        "scopes": [],
        "enforced": False,
        "break_glass_user_id": None,
        "needs_secret": False,
    }
    [put] = auth.calls("PUT")
    assert json.loads(put.content) == {
        "protocol": "saml",
        "issuer": ENTITY_ID,
        "entryPoint": SIGN_IN_URL,
        "certificates": [certificate()],
        "domain": f"{row.provider_id}.sso.invalid",
    }
    assert client.get(url, headers=as_user(OWNER_ID)).json() == response.json()


async def test_when_metadata_given_by_url_then_fetched_once(client, url, idp, auth):
    idp.document = metadata().encode()

    response = put_saml(client, url, metadata_url="https://idp.acme.example/metadata")

    assert response.status_code == 200, response.text
    assert len(idp.requests) == 1
    assert json.loads(auth.calls("PUT")[0].content)["issuer"] == ENTITY_ID


@pytest.mark.parametrize(
    ("break_idp", "code"),
    [
        (
            lambda idp: idp.hosts.update({"idp.acme.example": ["10.0.0.5"]}),
            "sso_issuer_not_public",
        ),
        (lambda idp: setattr(idp, "status", 500), "sso_discovery_failed"),
    ],
)
async def test_when_metadata_url_cannot_be_fetched_then_422(
    client, url, idp, auth, factory, break_idp, code
):
    break_idp(idp)

    response = put_saml(client, url, metadata_url="https://idp.acme.example/metadata")

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == code
    assert auth.requests == []
    assert await _row(factory) is None


@pytest.mark.parametrize(
    "xml",
    [
        "not xml",
        metadata(keys=""),
        metadata(services=sso_service("http://idp.acme.example/sso")),
        metadata(idp_descriptor() * 2),
        '<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]><x>&a;</x>',
    ],
    ids=["not xml", "no certificate", "http sign-in url", "two idps", "entity"],
)
async def test_when_metadata_is_invalid_then_422_and_nothing_written(
    client, url, auth, factory, xml
):
    response = put_saml(client, url, metadata_xml=xml)

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "sso_invalid_saml_metadata"
    assert response.json()["detail"]["message"]
    assert auth.requests == []
    assert await _row(factory) is None


async def test_when_auth_refuses_the_provider_then_saml_422_and_oidc_503(
    client, url, auth, factory
):
    auth.refuses_provider = True

    saml = put_saml(client, url)
    oidc = put_sso(client, url)

    assert saml.status_code == 422
    assert saml.json()["detail"]["code"] == "sso_invalid_saml_metadata"
    # platform-api built that body itself, so the owner cannot fix it.
    assert oidc.status_code == 503
    assert await _row(factory) is None


async def test_when_auth_down_then_saml_put_503(client, url, auth, factory):
    auth.mode = "down"

    assert put_saml(client, url).status_code == 503
    assert await _row(factory) is None


@pytest.mark.parametrize(
    "sources",
    [
        {"metadata_xml": None},
        {"metadata_xml": metadata(), "metadata_url": "https://idp.acme.example/m"},
    ],
)
async def test_when_not_exactly_one_metadata_source_then_422(
    client, url, auth, sources
):
    assert put_saml(client, url, **sources).status_code == 422
    assert auth.requests == []


async def test_when_protocol_unknown_then_422(client, url, auth):
    assert put_saml(client, url, protocol="ldap").status_code == 422
    assert auth.requests == []


async def test_when_certificate_rotates_then_same_provider_updated(client, url, auth):
    before = put_saml(client, url).json()
    keys = key_descriptor(bare(certificate("next")))

    after = put_saml(client, url, metadata_xml=metadata(keys=keys)).json()

    assert after == before
    [provider] = auth.providers.values()
    assert provider["certificates"] == [certificate("next")]


async def test_when_oidc_becomes_saml_then_no_secret_asked_and_provider_id_kept(
    client, url, factory
):
    oidc = put_sso(client, url).json()

    response = put_saml(client, url)

    assert response.status_code == 200, response.text
    saml = response.json()
    assert (saml["protocol"], saml["issuer"]) == ("saml", ENTITY_ID)
    provider_id = (await _row(factory)).provider_id
    assert oidc["redirect_uri"].endswith(f"/{provider_id}")
    assert saml["redirect_uri"].endswith(f"/{provider_id}")


async def test_when_saml_becomes_oidc_then_secret_required(client, url, factory):
    client_id = put_saml(client, url, metadata_xml=metadata(entity_id=ISSUER)).json()[
        "client_id"
    ]

    # Even for the same issuer and client id: auth holds no secret for SAML.
    refused = put_sso(client, url, client_id=client_id, client_secret=None)

    assert refused.status_code == 422
    assert refused.json()["detail"] == {"code": "sso_secret_required"}
    assert (await _row(factory)).protocol == "saml"
    assert put_sso(client, url).json()["protocol"] == "oidc"
