"""SAML IdP metadata for the tests, with certificates made for the run."""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from functools import cache

from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.hazmat.primitives.serialization import Encoding
from cryptography.x509.oid import NameOID

ENTITY_ID = "https://idp.acme.example/saml/entity"
SIGN_IN_URL = "https://idp.acme.example/saml/sso?tenant=1"
REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"
POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"


@cache
def certificate(name: str = "idp", *, elliptic: bool = False) -> str:
    """A self-signed certificate, PEM; the same one for the same arguments."""
    key = (
        ec.generate_private_key(ec.SECP256R1())
        if elliptic
        else rsa.generate_private_key(public_exponent=65537, key_size=2048)
    )
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.now(timezone.utc)
    return (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now)
        .not_valid_after(now + timedelta(days=2))
        .sign(key, hashes.SHA256())
        .public_bytes(Encoding.PEM)
        .decode()
    )


def bare(pem: str) -> str:
    """The base64 alone, as metadata carries it."""
    return "".join(pem.split("-----")[2].split())


def key_descriptor(*contents: str, use: str | None = "signing") -> str:
    attribute = "" if use is None else f' use="{use}"'
    data = "".join(f"<ds:X509Certificate>{c}</ds:X509Certificate>" for c in contents)
    return (
        f"<md:KeyDescriptor{attribute}><ds:KeyInfo><ds:X509Data>{data}"
        "</ds:X509Data></ds:KeyInfo></md:KeyDescriptor>"
    )


def sso_service(location: str = SIGN_IN_URL, binding: str = REDIRECT) -> str:
    return f'<md:SingleSignOnService Binding="{binding}" Location="{location}"/>'


def idp_descriptor(keys: str | None = None, services: str | None = None) -> str:
    return (
        '<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">'
        f"{key_descriptor(bare(certificate())) if keys is None else keys}"
        f"{sso_service() if services is None else services}</md:IDPSSODescriptor>"
    )


def metadata(
    descriptors: str | None = None,
    *,
    entity_id: str = ENTITY_ID,
    keys: str | None = None,
    services: str | None = None,
) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" '
        f'xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="{entity_id}">'
        f"{idp_descriptor(keys, services) if descriptors is None else descriptors}"
        "</md:EntityDescriptor>"
    )


def unreadable_certificate() -> str:
    return base64.b64encode(b"not a certificate").decode()
