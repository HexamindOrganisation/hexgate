"""An IdP's OIDC discovery document, fetched and checked before auth sees it.

An org owner types the issuer, so the issuer and every endpoint the document
names are URLs a user chose. The issuer is fetched through the API's SSRF
guard (``features/oauth/client_metadata.py``). The endpoints are fetched later
by auth, or opened by the browser, so here each must be https and its host
must resolve only to public addresses. auth then gets the endpoints
explicitly and never runs discovery itself.
"""

from __future__ import annotations

from dataclasses import astuple, dataclass
from typing import Any

from hexgate_api.features.oauth.client_metadata import (
    FetchSpec,
    PublicFetchError,
    check_public_host,
    fetch_public_json,
    parse_url,
)
from hexgate_api.settings import get_settings

TIMEOUT_SECONDS = 5.0
MAX_DOCUMENT_BYTES = 64 * 1024

WELL_KNOWN_PATH = "/.well-known/openid-configuration"

ENDPOINT_KEYS = ("authorization_endpoint", "token_endpoint", "jwks_uri")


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
        insecure="private" if get_settings().sso_allow_http_issuer else "off",
    )


async def discover(issuer: str) -> Endpoints:
    """Fetch ``issuer``'s discovery document and return its endpoints.

    Raises ``NotPublicError`` when the issuer or an endpoint is not https or
    not on a public address, ``PublicFetchError`` for any other failure.
    """
    spec = _spec("issuer")
    url = parse_url(issuer, spec)
    if url.query or url.fragment:
        raise PublicFetchError("issuer must have no query or fragment")
    document = await fetch_public_json(issuer.rstrip("/") + WELL_KNOWN_PATH, spec)
    # OIDC Discovery 1.0 §4.3: the document's issuer is the typed one, exactly.
    if document.get("issuer") != issuer:
        raise PublicFetchError("discovery document names a different issuer")
    endpoints = Endpoints(*(_endpoint(document, key) for key in ENDPOINT_KEYS))
    # userinfo is checked though auth is never sent it: a document naming a
    # private address there is not a document from a public IdP.
    checked = list(astuple(endpoints))
    if document.get("userinfo_endpoint") is not None:
        checked.append(_endpoint(document, "userinfo_endpoint"))
    await _check_endpoints(checked, already_checked=url.hostname)
    return endpoints


def _endpoint(document: dict[str, Any], key: str) -> str:
    value = document.get(key)
    if not isinstance(value, str) or not value:
        raise PublicFetchError(f"discovery document has no {key}")
    return value


async def _check_endpoints(endpoints: list[str], *, already_checked: str) -> None:
    """https on each endpoint, and each host resolved once: they mostly share
    the issuer's host, which the fetch has just checked."""
    spec = _spec("endpoint")
    urls = [parse_url(endpoint, spec) for endpoint in endpoints]
    hosts = {url.hostname: url for url in urls if url.hostname != already_checked}
    for url in hosts.values():
        await check_public_host(url, spec)
