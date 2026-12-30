"""A SAML IdP's metadata, read once into the few values auth pins.

An org owner pastes the document, or gives its URL, which is fetched through
the same SSRF guard as an OIDC issuer (``discovery.py``). Neither is stored:
auth keeps the entity id, the sign-in URL and the signing certificates, and
an IdP that changes one of them needs a new PUT.

``platform/auth/src/saml.ts`` (``isSamlInput``) refuses a provider that would
fail at every sign-in. The same rules are applied here, so the owner is told
what is wrong with the document.
"""

from __future__ import annotations

import base64
import re
from collections.abc import Iterator
from dataclasses import dataclass
from urllib.parse import urlsplit
from xml.etree import ElementTree

from cryptography import x509
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey
from cryptography.hazmat.primitives.serialization import Encoding

from hexgate_api.features.oauth.client_metadata import FetchSpec, fetch_public
from hexgate_api.features.sso.discovery import TIMEOUT_SECONDS, insecure_fetch
from hexgate_api.settings import get_settings

# AD FS describes every protocol it speaks in one document, often over 64 KiB.
MAX_METADATA_BYTES = 256 * 1024

_MD = "{urn:oasis:names:tc:SAML:2.0:metadata}"
_DS = "{http://www.w3.org/2000/09/xmldsig#}"
_REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"
_PEM_BEGIN = "-----BEGIN CERTIFICATE-----"
_PEM_END = "-----END CERTIFICATE-----"


class SamlMetadataError(Exception):
    """The metadata does not describe an IdP auth can use; the message says why
    and may be shown to the owner."""


@dataclass(frozen=True)
class SamlIdp:
    entity_id: str
    sign_in_url: str
    certificates: list[str]  # one PEM block each


def acs_url(provider_id: str) -> str:
    """Where the IdP makes the browser post its answer (auth's ACS_ROUTE)."""
    return f"{get_settings().auth_issuer}/sso/saml2/sp/acs/{provider_id}"


def sp_entity_id(provider_id: str) -> str:
    """Hexgate's name at the IdP, as auth's ``spEntityId`` builds it."""
    return f"{get_settings().auth_issuer}/sso/saml2/sp/metadata/{provider_id}"


async def fetch_metadata(url: str) -> str:
    """The document at ``url``; raises what ``discover`` raises for a URL the
    guard refuses or cannot fetch."""
    spec = FetchSpec(
        url_label="metadata_url",
        document_label="SAML metadata",
        timeout=TIMEOUT_SECONDS,
        max_bytes=MAX_METADATA_BYTES,
        insecure=insecure_fetch(),
        accept="application/samlmetadata+xml, application/xml, text/xml",
    )
    body = await fetch_public(url, spec)
    try:
        return body.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise SamlMetadataError("the metadata is not UTF-8 text") from None


def parse_metadata(xml: str) -> SamlIdp:
    """The one IdP ``xml`` describes. Raises ``SamlMetadataError``."""
    entity, idp = _find_idp(_parse_xml(xml))
    entity_id = entity.get("entityID", "").strip()
    if not entity_id:
        raise SamlMetadataError("the metadata has no entityID")
    return SamlIdp(
        entity_id=entity_id,
        sign_in_url=_sign_in_url(idp),
        certificates=_signing_certificates(idp),
    )


def _parse_xml(xml: str) -> ElementTree.Element:
    try:
        size = len(xml.encode())
    except UnicodeEncodeError:  # a lone surrogate, which JSON can carry
        raise SamlMetadataError("the metadata is not valid XML") from None
    if size > MAX_METADATA_BYTES:
        raise SamlMetadataError(f"the metadata exceeds {MAX_METADATA_BYTES} bytes")
    # Metadata never needs a DTD, and one can declare entities that expand to
    # gigabytes.
    if "<!DOCTYPE" in xml:
        raise SamlMetadataError("the metadata must not have a DOCTYPE")
    try:
        # A str, so an encoding the document declares is ignored.
        return ElementTree.fromstring(xml.strip())
    except ElementTree.ParseError:
        raise SamlMetadataError("the metadata is not valid XML") from None


def _find_idp(
    root: ElementTree.Element,
) -> tuple[ElementTree.Element, ElementTree.Element]:
    """The IdP's EntityDescriptor and its IDPSSODescriptor."""
    found = [
        (entity, idp)
        for entity in root.iter(f"{_MD}EntityDescriptor")
        for idp in entity.findall(f"{_MD}IDPSSODescriptor")
    ]
    if len(found) != 1:
        raise SamlMetadataError(
            f"the metadata must describe one identity provider, not {len(found)}"
        )
    return found[0]


def _sign_in_url(idp: ElementTree.Element) -> str:
    """Where auth sends the browser, by redirect: the only binding it uses."""
    for service in idp.findall(f"{_MD}SingleSignOnService"):
        if service.get("Binding") == _REDIRECT:
            return _checked_sign_in_url(service.get("Location", "").strip())
    raise SamlMetadataError(
        "the metadata has no SingleSignOnService with the HTTP-Redirect binding"
    )


def _checked_sign_in_url(url: str) -> str:
    """``url``, if auth accepts it and the browser can follow it.

    auth appends the request to it as text, so a fragment, a space or a bare
    ``?`` at the end breaks every sign-in.
    """
    try:
        parts = urlsplit(url)
        is_https = parts.scheme == "https" and bool(parts.hostname)
    except ValueError:
        is_https = False
    if not is_https:
        raise SamlMetadataError("the SingleSignOnService Location must be an https URL")
    if not url.isascii() or re.search(r"[\s#]", url) or url.endswith("?"):
        raise SamlMetadataError(
            "the SingleSignOnService Location must be plain ASCII, with no "
            "space, no fragment and no ? at the end"
        )
    return url


def _signing_certificates(idp: ElementTree.Element) -> list[str]:
    """Every RSA certificate the IdP may sign with, once each.

    RSA only: auth accepts no other signature, so an IdP with none of these
    could never sign anyone in.
    """
    certificates = [
        certificate.public_bytes(Encoding.PEM).decode()
        for encoded in _encoded_certificates(idp)
        if _has_rsa_key(certificate := _load_certificate(encoded))
    ]
    if not certificates:
        raise SamlMetadataError("the metadata has no RSA signing certificate")
    return list(dict.fromkeys(certificates))


def _encoded_certificates(idp: ElementTree.Element) -> Iterator[str]:
    """The base64 of each signing certificate, a PEM bundle in one element split."""
    for key in idp.findall(f"{_MD}KeyDescriptor"):
        # No ``use`` means the key serves for signing and encryption.
        if key.get("use", "signing") != "signing":
            continue
        for element in key.iter(f"{_DS}X509Certificate"):
            text = element.text or ""
            # Not a BEGIN(.*?)END regex: on many BEGINs with no END that takes
            # seconds, and the api has one worker.
            for block in text.split(_PEM_BEGIN)[1:] or [text]:
                yield block.partition(_PEM_END)[0]


def _load_certificate(encoded: str) -> x509.Certificate:
    try:
        der = base64.b64decode("".join(encoded.split()), validate=True)
        return x509.load_der_x509_certificate(der)
    except ValueError:
        raise SamlMetadataError(
            "the metadata has a signing certificate that cannot be read"
        ) from None


def _has_rsa_key(certificate: x509.Certificate) -> bool:
    try:
        return isinstance(certificate.public_key(), RSAPublicKey)
    except (ValueError, UnsupportedAlgorithm):
        return False
