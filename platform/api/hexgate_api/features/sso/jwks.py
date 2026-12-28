"""The auth service's public keys, which sign the SSO hand-off tokens.

Fetched without blocking: the API runs one worker, so PyJWT's own
``PyJWKClient`` (synchronous urllib, 30 s timeout) would stall every request
while auth is slow. A key id the cache does not hold triggers a refetch, at
most once a minute, so a stream of tokens with made-up key ids cannot turn
into a stream of requests to auth. After a failed fetch the wait is only 5 s:
with no key cached, every sign-in is refused until the next one.
"""

from __future__ import annotations

import asyncio
import logging
import time

import httpx
import jwt

from hexgate_api.settings import get_settings

_log = logging.getLogger(__name__)

TIMEOUT_SECONDS = 2.0
REFETCH_INTERVAL_SECONDS = 60.0
RETRY_INTERVAL_SECONDS = 5.0


class KeyNotFound(Exception):
    """No key with this id, or auth's keys could not be fetched."""


class JwksCache:
    def __init__(
        self, url: str, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._url = url
        self._transport = transport
        self._keys: dict[str, jwt.PyJWK] = {}
        self._next_fetch_at: float | None = None  # monotonic; None: right away
        self._lock = asyncio.Lock()

    async def key(self, kid: str) -> jwt.PyJWK:
        """The key with this id; raises ``KeyNotFound``."""
        if kid not in self._keys:
            await self._refresh()
        try:
            return self._keys[kid]
        except KeyError:
            raise KeyNotFound(kid) from None

    async def _refresh(self) -> None:
        # One fetch at a time; a request that waited on another's fetch
        # finds the interval not yet passed and reads what it brought.
        async with self._lock:
            now = time.monotonic()
            if self._next_fetch_at is not None and now < self._next_fetch_at:
                return
            self._next_fetch_at = now + RETRY_INTERVAL_SECONDS
            try:
                self._keys = await self._fetch()
                self._next_fetch_at = now + REFETCH_INTERVAL_SECONDS
            except (httpx.HTTPError, ValueError, jwt.PyJWKSetError) as exc:
                _log.warning("auth jwks fetch from %s failed: %r", self._url, exc)

    async def _fetch(self) -> dict[str, jwt.PyJWK]:
        # trust_env=False: auth is on the compose network, never via a proxy.
        async with httpx.AsyncClient(
            transport=self._transport,
            trust_env=False,
            timeout=TIMEOUT_SECONDS,
            follow_redirects=False,
        ) as client:
            response = await client.get(self._url)
        response.raise_for_status()
        keys = jwt.PyJWKSet.from_dict(response.json()).keys
        return {key.key_id: key for key in keys if key.key_id}


_cache: JwksCache | None = None


def get_jwks() -> JwksCache:
    """FastAPI dependency: one cache per process; tests override it."""
    global _cache
    if _cache is None:
        base = get_settings().auth_internal_url.rstrip("/")
        _cache = JwksCache(f"{base}/api/auth/jwks")
    return _cache
