"""Fetch a document from a URL a user typed without opening an SSRF hole.

Written for OAuth clients' metadata documents, and also used for an SSO
issuer's discovery document (``features/sso/discovery.py``) and a SAML IdP's
metadata (``features/sso/saml.py``), which an org owner names the same way.

An MCP client names itself by a URL, its Client ID Metadata Document, and the
API fetches that URL to learn where the client may redirect a login. Whoever
starts a login picks the URL, and the API sits on a private network, so an
unchecked fetch lets anyone make it call internal services. The guard resolves
the host once, refuses unless every address is public, and connects to the
address it checked: resolving again at connect time would let a DNS answer
that changed in between (rebinding) reach an address nobody checked.

The fetch follows no redirect (the target would skip the guard), stops after
``FETCH_TIMEOUT_SECONDS`` in total and reads at most ``MAX_DOCUMENT_BYTES``.
Caching the documents and checking what they say is the caller's job.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import socket
import ssl
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import SplitResult, urlsplit

import httpx

FETCH_TIMEOUT_SECONDS = 3.0
MAX_DOCUMENT_BYTES = 16 * 1024
# For every address but the last, so an unreachable first answer (an AAAA
# record seen from a container with no IPv6 route) leaves time for the next.
# httpcore applies it to the TCP connect and the TLS handshake separately, so
# a capped address can take up to twice this. The last address gets no cap of
# its own: a slow handshake on a host's only address may use the whole
# FETCH_TIMEOUT_SECONDS.
_CONNECT_TIMEOUT_SECONDS = 1.0

# Loopback hostnames, unbracketed as urlsplit gives them. An http client_id
# may name one when insecure client ids are allowed (dev and tests only, so a
# client on the developer's machine can log in), and client_cache.py lets a
# redirect_uri on one name any port.
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

# getaddrinfo can hold its thread long past FETCH_TIMEOUT_SECONDS. A pool of
# its own keeps a stuck resolver from starving asyncio.to_thread elsewhere in
# the API, as ai_act/render/pdf.py does for renders.
_dns_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="oauth-dns")

# Only global unicast IPv6 is fetched; that leaves out the IPv4-compatible,
# site-local and other legacy ranges ``is_global`` still calls global.
_GLOBAL_UNICAST_V6 = ipaddress.IPv6Network("2000::/3")
# RFC 6052 NAT64: on a NAT64 network this prefix reaches the IPv4 address in
# its last 32 bits, so that address is the one to check.
_NAT64_V6 = ipaddress.IPv6Network("64:ff9b::/96")

# Built once: a new context parses the whole CA bundle, a few ms of CPU on
# the event loop per fetch. Sharing it is safe because the hostname is checked
# per connection and the one setting httpcore writes to it per connection,
# the ALPN list, is always ["http/1.1"] here (no client enables http2).
_SSL_CONTEXT = httpx.create_ssl_context()

type IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address

# What a fetch accepts beyond https to public addresses. "loopback": an http
# URL on a loopback name, and loopback addresses for it. "private": http on
# any host, and any address. Both are for dev and tests only.
type Insecure = Literal["off", "loopback", "private"]


class PublicFetchError(Exception):
    """The document could not be fetched or is not what the caller asked for.

    The message says why and names no internal address, so the caller may
    show it to the user who typed the URL.
    """


class NotPublicError(PublicFetchError):
    """The URL is not https, or its host resolves to a non-public address."""


class ClientMetadataError(Exception):
    """The client's metadata document could not be fetched or is not a JSON object.

    Carries the guard's message, which names no internal address.
    """


@dataclass(frozen=True)
class FetchSpec:
    """How one kind of document is fetched, and how its errors read."""

    url_label: str  # names the URL in messages: "client_id"
    document_label: str  # names the document: "client metadata"
    timeout: float
    max_bytes: int
    insecure: Insecure = "off"
    accept: str = "application/json"


async def fetch_client_metadata(
    client_id: str, *, allow_insecure_localhost: bool = False
) -> dict[str, Any]:
    """Fetch the document at ``client_id`` and return its JSON object.

    ``client_id`` must be an ``https`` URL whose host resolves only to public
    addresses. With ``allow_insecure_localhost`` an ``http`` URL on a loopback
    host is accepted as well (``HEXGATE_OAUTH_ALLOW_INSECURE_CLIENT_IDS``).

    Raises ``ClientMetadataError`` for a refused URL, an unresolvable or
    non-public host, a timeout, a connection or TLS failure, any status but
    200 (redirects included), a body over the cap, and a body that is not a
    JSON object.
    """
    spec = FetchSpec(
        url_label="client_id",
        document_label="client metadata",
        timeout=FETCH_TIMEOUT_SECONDS,
        max_bytes=MAX_DOCUMENT_BYTES,
        insecure="loopback" if allow_insecure_localhost else "off",
    )
    try:
        return await fetch_public_json(client_id, spec)
    except PublicFetchError as exc:
        raise ClientMetadataError(str(exc)) from exc


async def fetch_public_json(raw_url: str, spec: FetchSpec) -> dict[str, Any]:
    """Fetch the JSON object at ``raw_url`` under the guard.

    Raises ``NotPublicError`` for a URL that is not https or a host that is
    not public, ``PublicFetchError`` for every other failure.
    """
    return _parse_document(await fetch_public(raw_url, spec), spec)


async def fetch_public(raw_url: str, spec: FetchSpec) -> bytes:
    """Fetch the body at ``raw_url`` under the guard, whatever it holds.

    Raises as ``fetch_public_json`` does, the JSON errors aside.
    """
    url = parse_url(raw_url, spec)
    try:
        async with asyncio.timeout(spec.timeout):
            addresses = await _checked_addresses(url, spec)
            return await _get_from_any(url, addresses, spec)
    except TimeoutError as exc:
        raise PublicFetchError(
            f"{spec.document_label} fetch timed out after {spec.timeout:g}s"
        ) from exc


def parse_url(raw_url: str, spec: FetchSpec) -> SplitResult:
    """Parse an absolute URL the guard may fetch."""
    label, insecure = spec.url_label, spec.insecure
    # A URI is ASCII (RFC 3986); an IDN host arrives in its xn-- form. Refusing
    # the rest up front keeps raw Unicode out of the Host header and the SNI,
    # which httpx encodes as ASCII.
    if not raw_url.isascii():
        raise PublicFetchError(f"{label} must be an ASCII URL")
    try:
        url = urlsplit(raw_url)
        url.port  # raises on a port that is not a number in range
        httpx.URL(raw_url)  # refuses control characters urlsplit keeps
    except (ValueError, httpx.InvalidURL) as exc:
        raise PublicFetchError(f"{label} is not a valid URL") from exc
    if not url.hostname:
        raise PublicFetchError(f"{label} must be an absolute URL")
    if url.scheme == "https" or (
        url.scheme == "http"
        and (
            insecure == "private"
            or (insecure == "loopback" and url.hostname in LOOPBACK_HOSTS)
        )
    ):
        return url
    raise NotPublicError(f"{label} must be an https URL")


async def check_public_host(url: SplitResult, spec: FetchSpec) -> None:
    """Refuse a host that does not resolve, or resolves to an address the
    guard would not fetch from."""
    try:
        async with asyncio.timeout(spec.timeout):
            await _checked_addresses(url, spec)
    except TimeoutError as exc:
        raise PublicFetchError(
            f"{spec.url_label} host lookup timed out after {spec.timeout:g}s"
        ) from exc


async def _checked_addresses(url: SplitResult, spec: FetchSpec) -> list[IPAddress]:
    """Resolve the host and return its addresses, if every one is allowed.

    All of them are checked, not only the one that answers: a host resolving
    to one public and one private address is refused, since which of them
    gets connected to is not something to rely on.
    """
    label, insecure = spec.url_label, spec.insecure
    addresses = await _resolve(url.hostname)
    if not addresses:
        raise PublicFetchError(f"{label} host {url.hostname!r} did not resolve")
    allow_loopback = insecure == "loopback" and url.scheme == "http"
    for address in addresses:
        if not (
            insecure == "private"
            or _is_public(address)
            or (allow_loopback and address.is_loopback)
        ):
            raise NotPublicError(
                f"{label} host {url.hostname!r} resolves to a non-public address"
            )
    return addresses


async def _resolve(host: str) -> list[IPAddress]:
    """The host's addresses; none when it does not resolve."""
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.run_in_executor(
            _dns_pool, socket.getaddrinfo, host, None, 0, socket.SOCK_STREAM
        )
    # UnicodeError: the idna codec refuses an empty or over-long label before
    # any lookup.
    except (socket.gaierror, UnicodeError):
        return []
    # A link-local answer keeps its zone ("fe80::1%eth0"); ip_address parses
    # it and still classifies the address as link-local.
    return [ipaddress.ip_address(info[4][0]) for info in infos]


def _is_public(address: IPAddress) -> bool:
    embedded = _embedded_ipv4(address)
    if embedded is not None:
        return _is_public(embedded)
    if address.version == 6 and address not in _GLOBAL_UNICAST_V6:
        return False
    return address.is_global and not address.is_multicast


def _embedded_ipv4(address: IPAddress) -> ipaddress.IPv4Address | None:
    """The IPv4 address an IPv6 address actually reaches, when it carries one.

    ``::ffff:10.0.0.5`` is 10.0.0.5 to the socket layer, and the 6to4, Teredo
    and NAT64 forms are routed to theirs, so the IPv4 address is what the
    guard must judge.
    """
    if address.version == 4:
        return None
    if address.ipv4_mapped is not None:
        return address.ipv4_mapped
    if address.sixtofour is not None:
        return address.sixtofour
    if address.teredo is not None:
        return address.teredo[1]
    if address in _NAT64_V6:
        return ipaddress.IPv4Address(int(address) & 0xFFFFFFFF)
    return None


async def _get_from_any(
    url: SplitResult, addresses: list[IPAddress], spec: FetchSpec
) -> bytes:
    """GET ``url`` from the first address that accepts a connection.

    Only a failure to connect moves on to the next address, and httpcore
    reports a failed TLS handshake as one; once an address answers over a
    verified connection, its answer is final.
    """
    for index, address in enumerate(addresses):
        last = index == len(addresses) - 1
        try:
            return await _get(
                url, address, spec, None if last else _CONNECT_TIMEOUT_SECONDS
            )
        except (httpx.ConnectError, httpx.ConnectTimeout):
            continue
        # ssl.SSLError: a TLS alert after the handshake (a server demanding a
        # client certificate under TLS 1.3) reaches here unmapped by httpcore.
        except (httpx.HTTPError, ssl.SSLError) as exc:
            raise PublicFetchError(
                f"{spec.document_label} fetch failed: {type(exc).__name__}"
            ) from exc
    raise PublicFetchError(
        f"could not connect to {spec.url_label} host {url.hostname!r} or verify its "
        "certificate"
    )


async def _get(
    url: SplitResult,
    address: IPAddress,
    spec: FetchSpec,
    connect_timeout: float | None,
) -> bytes:
    """GET ``url`` from ``address``, keeping the URL's host for Host and TLS.

    The request goes to the checked IP, never to the hostname, so nothing
    resolves it a second time. The certificate is still verified against the
    hostname, through the ``sni_hostname`` extension.
    """
    target = httpx.URL(
        scheme=url.scheme,
        host=str(address),
        port=url.port,
        path=url.path or "/",
        query=url.query.encode() or None,  # b"" would send a bare "?"
    )
    host_header = url.netloc.rpartition("@")[2]  # keeps [::1] brackets and the port
    # An explicit transport also means httpx applies no proxy from the
    # environment, which would connect (and resolve) where the guard never looked.
    async with httpx.AsyncClient(
        transport=_transport(),
        follow_redirects=False,
        timeout=httpx.Timeout(spec.timeout, connect=connect_timeout),
    ) as client:
        async with client.stream(
            "GET",
            target,
            headers={
                "Host": host_header,
                "Accept": spec.accept,
                "Accept-Encoding": "identity",
            },
            extensions={"sni_hostname": url.hostname},
        ) as response:
            if response.is_redirect:
                raise PublicFetchError(
                    f"{spec.url_label} answered with a redirect, which is not followed"
                )
            if response.status_code != 200:
                raise PublicFetchError(
                    f"{spec.url_label} answered HTTP {response.status_code}"
                )
            return await _read_capped(response, spec)


def _transport() -> httpx.AsyncBaseTransport:
    return httpx.AsyncHTTPTransport(verify=_SSL_CONTEXT)


async def _read_capped(response: httpx.Response, spec: FetchSpec) -> bytes:
    """Read the raw body, refusing it as soon as it passes the cap.

    Raw bytes, not decoded ones: the request asks for no compression, so a
    compressed answer fails to parse rather than inflating past the cap.
    """
    too_large = PublicFetchError(
        f"{spec.document_label} document exceeds {spec.max_bytes} bytes"
    )
    declared = response.headers.get("Content-Length")
    if declared is not None and declared.isdigit() and int(declared) > spec.max_bytes:
        raise too_large
    body = bytearray()
    async for chunk in response.aiter_raw():
        body += chunk
        if len(body) > spec.max_bytes:
            raise too_large
    return bytes(body)


def _parse_document(body: bytes, spec: FetchSpec) -> dict[str, Any]:
    try:
        document = json.loads(body)
    # ValueError covers JSONDecodeError and UnicodeDecodeError; a deeply nested
    # array fits in the cap and overflows the parser's recursion instead.
    except (ValueError, RecursionError) as exc:
        raise PublicFetchError(
            f"{spec.document_label} document is not valid JSON"
        ) from exc
    if not isinstance(document, dict):
        raise PublicFetchError(f"{spec.document_label} document is not a JSON object")
    return document
