"""An IdP's OIDC discovery document, fetched and checked before auth sees it.

An org owner types the issuer, so the issuer and every endpoint the document
names are URLs a user chose. The issuer is fetched through the API's SSRF
guard (``features/oauth/client_metadata.py``). The endpoints are fetched later
by auth, or opened by the browser, so here each must be https and its host
must resolve only to public addresses. auth then gets the endpoints
explicitly and never runs discovery itself.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from hexgate_api.features.oauth.client_metadata import (
    FetchSpec,
    Insecure,
    PublicFetchError,
    check_public_host,
    fetch_public_json,
    parse_url,
)
from hexgate_api.settings import get_settings

TIMEOUT_SECONDS = 5.0
MAX_DOCUMENT_BYTES = 64 * 1024

WELL_KNOWN_PATH = "/.well-known/openid-configuration"


class DiscoveryFailed(PublicFetchError):
    """No usable discovery document at the issuer."""


class IssuerNotPublic(PublicFetchError):
    """The issuer or an endpoint is not https or not on a public address."""


@dataclass(frozen=True)
class Endpoints:
    authorization: str
    token: str
    jwks: str


def _spec(url_label: str) -> FetchSpec:
    return FetchSpec(
        url_label=url_label,
        document_label="discovery",
        timeout=TIMEOUT_SECONDS,
        max_bytes=MAX_DOCUMENT_BYTES,
        error=DiscoveryFailed,
        not_public_error=IssuerNotPublic,
    )


def _insecure() -> Insecure:
    return "private" if get_settings().sso_allow_http_issuer else "off"


async def discover(issuer: str) -> Endpoints:
    """Fetch ``issuer``'s discovery document and return its endpoints.

    Raises ``IssuerNotPublic`` or ``DiscoveryFailed``.
    """
    spec = _spec("issuer")
    url = parse_url(issuer, spec, insecure=_insecure())
    if url.query or url.fragment:
        raise DiscoveryFailed("issuer must have no query or fragment")
    document = await fetch_public_json(
        issuer.rstrip("/") + WELL_KNOWN_PATH, spec, insecure=_insecure()
    )
    # OIDC Discovery 1.0 §4.3: the document's issuer is the typed one, exactly.
    if document.get("issuer") != issuer:
        raise DiscoveryFailed("discovery document names a different issuer")
    endpoints = Endpoints(
        authorization=_endpoint(document, "authorization_endpoint"),
        token=_endpoint(document, "token_endpoint"),
        jwks=_endpoint(document, "jwks_uri"),
    )
    # userinfo is checked though auth is never sent it: a document naming a
    # private address there is not a document from a public IdP.
    optional = document.get("userinfo_endpoint")
    checked = [endpoints.authorization, endpoints.token, endpoints.jwks]
    if optional is not None:
        checked.append(_endpoint(document, "userinfo_endpoint"))
    for endpoint in checked:
        await _check_endpoint(endpoint)
    return endpoints


def _endpoint(document: dict[str, Any], key: str) -> str:
    value = document.get(key)
    if not isinstance(value, str) or not value:
        raise DiscoveryFailed(f"discovery document has no {key}")
    return value


async def _check_endpoint(endpoint: str) -> None:
    spec = _spec("endpoint")
    url = parse_url(endpoint, spec, insecure=_insecure())
    await check_public_host(url, spec, insecure=_insecure())
