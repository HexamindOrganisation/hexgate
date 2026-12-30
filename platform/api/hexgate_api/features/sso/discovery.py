"""An IdP's OIDC discovery document, fetched and checked before auth sees it.

An org owner types the issuer, so the issuer and every endpoint the document
names are URLs a user chose. The issuer is fetched through the API's SSRF
guard (``features/oauth/client_metadata.py``). The endpoints are fetched later
by auth, or opened by the browser, so here each must be https and its host
must resolve only to public addresses. auth then gets the endpoints
explicitly and never runs discovery itself.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import SplitResult, urlunsplit

from hexgate_api.features.oauth.client_metadata import (
    FetchSpec,
    Insecure,
    NotPublicError,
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

# A host and an optional port, with nothing a browser-style URL parser could
# read differently: no userinfo, no backslash, no percent-encoding.
_PLAIN_NETLOC = re.compile(r"(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]+)?")


@dataclass(frozen=True)
class Endpoints:
    authorization: str
    token: str
    jwks: str


def insecure_fetch() -> Insecure:
    """What the SSO fetches accept beyond https to public addresses."""
    return "private" if get_settings().sso_allow_http_issuer else "off"


def _spec(url_label: str) -> FetchSpec:
    return FetchSpec(
        url_label=url_label,
        document_label="discovery",
        timeout=TIMEOUT_SECONDS,
        max_bytes=MAX_DOCUMENT_BYTES,
        insecure=insecure_fetch(),
    )


async def discover(issuer: str) -> Endpoints:
    """Fetch ``issuer``'s discovery document and return its endpoints.

    Raises ``NotPublicError`` when the issuer or an endpoint is not https or
    not on a public address, ``PublicFetchError`` for any other failure.
    """
    spec = _spec("issuer")
    url = _parse_plain(issuer, spec)
    if url.query or url.fragment:
        raise PublicFetchError("issuer must have no query or fragment")
    document = await fetch_public_json(issuer.rstrip("/") + WELL_KNOWN_PATH, spec)
    # OIDC Discovery 1.0 §4.3: the document's issuer is the typed one, exactly.
    if document.get("issuer") != issuer:
        raise PublicFetchError("discovery document names a different issuer")
    endpoint_spec = _spec("endpoint")
    keys = list(ENDPOINT_KEYS)
    # userinfo is checked though auth is never sent it: a document naming a
    # private address there is not a document from a public IdP.
    if document.get("userinfo_endpoint") is not None:
        keys.append("userinfo_endpoint")
    urls = [_parse_plain(_endpoint(document, key), endpoint_spec) for key in keys]
    await _check_hosts(urls, endpoint_spec, already_checked=url.hostname)
    # auth gets the URLs as parsed here, never the document's own strings.
    return Endpoints(*(urlunsplit(u) for u in urls[: len(ENDPOINT_KEYS)]))


def _endpoint(document: dict[str, Any], key: str) -> str:
    value = document.get(key)
    if not isinstance(value, str) or not value:
        raise PublicFetchError(f"discovery document has no {key}")
    return value


def _parse_plain(raw: str, spec: FetchSpec) -> SplitResult:
    """``parse_url``, refusing any URL whose host auth could read differently.

    auth (Node) parses these with WHATWG ``new URL()``, which reads
    ``https://10.0.0.5\\@idp.example/`` as host 10.0.0.5 where Python reads
    idp.example: the host checked here would not be the host auth calls.
    """
    url = parse_url(raw, spec)
    if "\\" in raw or not _PLAIN_NETLOC.fullmatch(url.netloc):
        raise NotPublicError(
            f"{spec.url_label} must name a plain host, with no user part, "
            "backslash or percent-encoding"
        )
    return url


async def _check_hosts(
    urls: list[SplitResult], spec: FetchSpec, *, already_checked: str
) -> None:
    """Each host resolved once: endpoints mostly share the issuer's host,
    which the fetch has just checked."""
    hosts = {url.hostname: url for url in urls if url.hostname != already_checked}
    for url in hosts.values():
        await check_public_host(url, spec)
