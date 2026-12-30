"""SAML metadata: what it is read into, and each document it refuses."""

from __future__ import annotations

import time

import pytest

from hexgate_api.features.oauth.client_metadata import NotPublicError, PublicFetchError
from hexgate_api.features.sso.saml import (
    MAX_METADATA_BYTES,
    SamlIdp,
    SamlMetadataError,
    fetch_metadata,
    parse_metadata,
)
from tests.features.sso.saml_metadata import (
    ENTITY_ID,
    POST,
    SIGN_IN_URL,
    bare,
    certificate,
    idp_descriptor,
    key_descriptor,
    metadata,
    sso_service,
    unreadable_certificate,
)

URL = "https://idp.acme.example/metadata?app=1"


pytestmark = pytest.mark.usefixtures("fresh_settings")


# --- parsing ---------------------------------------------------------------


def test_parse_metadata_happy_path():
    assert parse_metadata(metadata()) == SamlIdp(
        entity_id=ENTITY_ID, sign_in_url=SIGN_IN_URL, certificates=[certificate()]
    )


def test_when_idp_rotates_its_key_then_both_signing_certificates_kept_once():
    old, new = certificate(), certificate("next")
    keys = (
        key_descriptor(bare(old))
        + key_descriptor(bare(new), use=None)
        + key_descriptor(bare(old))
        + key_descriptor(bare(certificate("encryption")), use="encryption")
    )

    assert parse_metadata(metadata(keys=keys)).certificates == [old, new]


@pytest.mark.parametrize("layout", ["one element", "two elements", "wrapped base64"])
def test_when_certificates_come_bundled_then_one_pem_block_each(layout):
    first, second = certificate(), certificate("next")
    keys = {
        "one element": key_descriptor(first + second),
        "two elements": key_descriptor(bare(first), bare(second)),
        "wrapped base64": key_descriptor(
            "\n  ".join(first.splitlines()[1:-1]), "\t" + bare(second) + "\r\n"
        ),
    }[layout]

    assert parse_metadata(metadata(keys=keys)).certificates == [first, second]


def test_when_pem_blocks_never_end_then_refused_quickly():
    begin = "-----BEGIN CERTIFICATE-----"
    keys = key_descriptor(begin * (250 * 1024 // len(begin)))

    started = time.process_time()
    with pytest.raises(SamlMetadataError, match="cannot be read"):
        parse_metadata(metadata(keys=keys))
    # Quadratic matching took about 12 s here; the api's one worker would stall.
    assert time.process_time() - started < 2


def test_when_a_certificate_is_not_rsa_then_only_the_rsa_one_kept():
    keys = key_descriptor(bare(certificate("ec", elliptic=True)), bare(certificate()))

    assert parse_metadata(metadata(keys=keys)).certificates == [certificate()]


def test_when_entity_also_describes_a_service_provider_then_idp_part_read():
    sp = f"<md:SPSSODescriptor>{key_descriptor(bare(certificate('sp')))}</md:SPSSODescriptor>"

    idp = parse_metadata(metadata(sp + idp_descriptor()))

    assert idp.certificates == [certificate()]


def test_when_post_binding_listed_first_then_redirect_location_used():
    services = sso_service("https://idp.acme.example/post", POST) + sso_service()

    assert parse_metadata(metadata(services=services)).sign_in_url == SIGN_IN_URL


def test_when_values_are_padded_then_trimmed():
    idp = parse_metadata(
        metadata(entity_id=f" {ENTITY_ID}\n", services=sso_service(f" {SIGN_IN_URL}\n"))
    )

    assert (idp.entity_id, idp.sign_in_url) == (ENTITY_ID, SIGN_IN_URL)


@pytest.mark.parametrize(
    ("keys", "message"),
    [
        ("", "no RSA signing certificate"),
        (
            key_descriptor(bare(certificate()), use="encryption"),
            "no RSA signing certificate",
        ),
        (
            key_descriptor(bare(certificate("ec", elliptic=True))),
            "no RSA signing certificate",
        ),
        (key_descriptor(unreadable_certificate()), "cannot be read"),
        (key_descriptor("***"), "cannot be read"),
        (key_descriptor("!" + bare(certificate())), "cannot be read"),
        (key_descriptor(bare(certificate()), ""), "cannot be read"),
    ],
    ids=[
        "none",
        "encryption only",
        "ec only",
        "not a certificate",
        "junk",
        "stray character",
        "empty",
    ],
)
def test_when_no_usable_signing_certificate_then_refused(keys, message):
    with pytest.raises(SamlMetadataError, match=message):
        parse_metadata(metadata(keys=keys))


@pytest.mark.parametrize(
    "location",
    [
        "http://idp.acme.example/sso",
        "javascript:alert(1)//https://idp.acme.example/sso",
        "idp.acme.example/sso",
        "https:///sso",
        "https://[::1/sso",
        "",
    ],
)
def test_when_sign_in_url_is_not_https_then_refused(location):
    with pytest.raises(SamlMetadataError, match="https URL"):
        parse_metadata(metadata(services=sso_service(location)))


@pytest.mark.parametrize(
    "location",
    [
        "https://idp.acme.example/s so",
        "https://idp.acme.example/s&#10;so",
        "https://idp.acme.example/sso#login",
        "https://idp.acme.example/sso?",
        "https://idp.acme.example/ssö",
        "https://idp.acme.example/s\u00a0so",
    ],
)
def test_when_request_appended_to_sign_in_url_would_break_then_refused(location):
    with pytest.raises(SamlMetadataError, match="plain ASCII"):
        parse_metadata(metadata(services=sso_service(location)))


@pytest.mark.parametrize("services", ["", sso_service(binding=POST)])
def test_when_no_redirect_binding_then_refused(services):
    with pytest.raises(SamlMetadataError, match="HTTP-Redirect"):
        parse_metadata(metadata(services=services))


@pytest.mark.parametrize("descriptors", ["", idp_descriptor() * 2])
def test_when_not_exactly_one_idp_then_refused(descriptors):
    with pytest.raises(SamlMetadataError, match="one identity provider"):
        parse_metadata(metadata(descriptors))


def _federation(*entities: str) -> str:
    inside = "".join(entity.split("?>", 1)[1] for entity in entities)
    namespace = "urn:oasis:names:tc:SAML:2.0:metadata"
    return f'<EntitiesDescriptor xmlns="{namespace}">{inside}</EntitiesDescriptor>'


def test_when_one_idp_is_wrapped_in_entities_descriptor_then_read():
    sp = metadata("<md:SPSSODescriptor/>", entity_id="https://sp.example")

    assert parse_metadata(_federation(sp, metadata())) == parse_metadata(metadata())


def test_when_two_entities_each_hold_an_idp_then_refused():
    other = metadata(entity_id="https://other.example")

    with pytest.raises(SamlMetadataError, match="one identity provider, not 2"):
        parse_metadata(_federation(metadata(), other))


def test_when_no_entity_id_then_refused():
    with pytest.raises(SamlMetadataError, match="entityID"):
        parse_metadata(metadata(entity_id=" "))


@pytest.mark.parametrize("xml", ["", "not xml", "<a>", "\ud800<a/>", "{}"])
def test_when_not_xml_then_refused(xml):
    with pytest.raises(SamlMetadataError, match="not valid XML"):
        parse_metadata(xml)


@pytest.mark.parametrize(
    "before", ["", '<?xml version="1.0"?>\n', "<!-- from our IdP -->"]
)
def test_when_entities_declared_then_refused_unexpanded(before):
    bomb = '<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><x>&b;</x>'

    with pytest.raises(SamlMetadataError, match="DOCTYPE"):
        parse_metadata(before + bomb)


def test_when_deeply_nested_then_refused_not_crashed():
    depth = MAX_METADATA_BYTES // 7

    with pytest.raises(SamlMetadataError, match="one identity provider"):
        parse_metadata("<a>" * depth + "</a>" * depth)


def test_when_metadata_is_over_the_cap_in_bytes_then_refused():
    xml = metadata()
    room = MAX_METADATA_BYTES - len(xml.encode()) - len("<!---->")
    # Two bytes a character: at the cap in bytes, about half of it in characters.
    comment = "é" * (room // 2) + "x" * (room % 2)

    assert parse_metadata(f"{xml}<!--{comment}-->").entity_id == ENTITY_ID
    with pytest.raises(SamlMetadataError, match="exceeds"):
        parse_metadata(f"{xml}<!--{comment}x-->")


# --- fetching --------------------------------------------------------------


async def test_fetch_metadata_happy_path(idp):
    idp.document = b"\xef\xbb\xbf" + metadata().encode()

    assert await fetch_metadata(URL) == metadata()
    [request] = idp.requests
    assert request.headers["Host"] == "idp.acme.example"
    assert request.url.raw_path == b"/metadata?app=1"
    assert "xml" in request.headers["Accept"]


async def test_when_metadata_url_is_private_then_not_public(idp):
    idp.hosts["idp.acme.example"] = ["10.0.0.5"]

    with pytest.raises(NotPublicError, match="metadata_url .* non-public"):
        await fetch_metadata(URL)
    assert idp.requests == []


async def test_when_metadata_url_is_http_then_not_public(idp):
    with pytest.raises(NotPublicError, match="https"):
        await fetch_metadata("http://clickhouse:8123")
    assert idp.requests == []


async def test_when_metadata_url_redirects_then_refused(idp):
    idp.status = 302
    idp.headers = {"Location": "https://idp.acme.example/moved"}

    with pytest.raises(PublicFetchError, match="redirect"):
        await fetch_metadata(URL)


async def test_when_metadata_is_at_the_cap_then_read_and_over_it_refused(idp):
    idp.document = b" " * MAX_METADATA_BYTES
    assert len(await fetch_metadata(URL)) == MAX_METADATA_BYTES

    idp.document += b" "
    with pytest.raises(PublicFetchError, match="exceeds"):
        await fetch_metadata(URL)


async def test_when_metadata_is_not_utf8_then_refused(idp):
    idp.document = metadata().encode("utf-16")

    with pytest.raises(SamlMetadataError, match="UTF-8"):
        await fetch_metadata(URL)
