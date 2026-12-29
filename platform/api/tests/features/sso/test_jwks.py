"""The auth JWKS cache: fetched without blocking, refetched at most once a minute."""

from __future__ import annotations

import asyncio

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from hexgate_api.features.sso import jwks as jwks_mod
from hexgate_api.features.sso.jwks import JwksCache, KeyNotFound
from tests.features.sso.conftest import ed25519_jwk

URL = "http://auth:3000/api/auth/jwks"


def jwk(kid: str) -> dict:
    return ed25519_jwk(Ed25519PrivateKey.generate().public_key(), kid)


class FakeJwks:
    def __init__(self, *kids: str, status: int = 200, delay: float = 0.0):
        self.keys = [jwk(kid) for kid in kids]
        self.status = status
        self.delay = delay
        self.fetches = 0

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.fetches += 1
        if self.delay:
            await asyncio.sleep(self.delay)
        return httpx.Response(self.status, json={"keys": self.keys})

    def cache(self) -> JwksCache:
        return JwksCache(URL, transport=httpx.MockTransport(self.handle))


async def test_key_happy_path() -> None:
    fake = FakeJwks("k1")
    key = await fake.cache().key("k1")
    assert isinstance(key, jwt.PyJWK)
    assert key.key_id == "k1"


async def test_when_kid_known_then_no_refetch() -> None:
    fake = FakeJwks("k1")
    cache = fake.cache()
    await cache.key("k1")
    await cache.key("k1")
    assert fake.fetches == 1


async def test_when_unknown_kids_within_a_minute_then_fetched_once() -> None:
    fake = FakeJwks("k1")
    cache = fake.cache()
    await cache.key("k1")
    for kid in ("nope-1", "nope-2"):
        with pytest.raises(KeyNotFound):
            await cache.key(kid)
    assert fake.fetches == 1


async def test_when_a_minute_passed_then_unknown_kid_refetches(monkeypatch) -> None:
    fake = FakeJwks("k1")
    cache = fake.cache()
    now = [1000.0]
    monkeypatch.setattr(jwks_mod.time, "monotonic", lambda: now[0])
    await cache.key("k1")
    fake.keys.append(jwk("k2"))  # auth rotated its key
    now[0] += jwks_mod.REFETCH_INTERVAL_SECONDS
    assert (await cache.key("k2")).key_id == "k2"
    assert fake.fetches == 2


async def _timeout(request: httpx.Request) -> httpx.Response:
    raise httpx.ReadTimeout("timed out", request=request)


@pytest.mark.parametrize("status", [500, 404])
async def test_when_auth_errs_then_key_not_found(status) -> None:
    with pytest.raises(KeyNotFound):
        await FakeJwks("k1", status=status).cache().key("k1")


async def test_when_auth_times_out_then_key_not_found() -> None:
    cache = JwksCache(URL, transport=httpx.MockTransport(_timeout))
    with pytest.raises(KeyNotFound):
        await cache.key("k1")


async def test_when_auth_down_then_key_not_found_and_old_keys_kept() -> None:
    fake = FakeJwks("k1")
    cache = fake.cache()
    await cache.key("k1")
    cache._next_fetch_at = None  # let the next unknown kid refetch
    fake.status = 503
    with pytest.raises(KeyNotFound):
        await cache.key("k2")
    assert (await cache.key("k1")).key_id == "k1"


async def test_when_a_fetch_failed_then_retried_after_seconds(monkeypatch) -> None:
    fake = FakeJwks("k1", status=503)  # auth still starting after a deploy
    cache = fake.cache()
    now = [1000.0]
    monkeypatch.setattr(jwks_mod.time, "monotonic", lambda: now[0])
    for _ in range(2):  # the second one waits, whatever its key id
        with pytest.raises(KeyNotFound):
            await cache.key("k1")
    assert fake.fetches == 1
    fake.status = 200
    now[0] += jwks_mod.RETRY_INTERVAL_SECONDS
    assert (await cache.key("k1")).key_id == "k1"
    now[0] += jwks_mod.RETRY_INTERVAL_SECONDS  # a success waits the full minute
    with pytest.raises(KeyNotFound):
        await cache.key("nope")
    assert fake.fetches == 2


async def test_when_fetch_slow_then_a_known_kid_does_not_wait() -> None:
    fake = FakeJwks("k1")
    cache = fake.cache()
    await cache.key("k1")
    cache._next_fetch_at = None
    fake.delay = 5.0
    slow = asyncio.create_task(cache.key("unknown"))
    await asyncio.sleep(0)  # the slow fetch is now under way
    # A concurrent request with a known key is served while auth is slow.
    key = await asyncio.wait_for(cache.key("k1"), timeout=0.5)
    assert key.key_id == "k1"
    slow.cancel()


def test_get_jwks_happy_path(monkeypatch) -> None:
    monkeypatch.setattr(jwks_mod, "_cache", None)
    monkeypatch.setenv("HEXGATE_AUTH_INTERNAL_URL", "http://auth.test:3000")
    jwks_mod.get_settings.cache_clear()
    try:
        cache = jwks_mod.get_jwks()
        assert cache._url == "http://auth.test:3000/api/auth/jwks"
        assert jwks_mod.get_jwks() is cache
    finally:
        jwks_mod.get_settings.cache_clear()


def test_when_internal_url_ends_in_a_slash_then_one_slash(monkeypatch) -> None:
    monkeypatch.setattr(jwks_mod, "_cache", None)
    monkeypatch.setenv("HEXGATE_AUTH_INTERNAL_URL", "http://auth.test:3000/")
    jwks_mod.get_settings.cache_clear()
    try:
        assert jwks_mod.get_jwks()._url == "http://auth.test:3000/api/auth/jwks"
    finally:
        jwks_mod.get_settings.cache_clear()
