"""A fake IdP and a fake DNS for the SSO tests.

Discovery runs through the real SSRF guard; only ``_resolve`` (DNS) and
``_transport`` (the network) of ``client_metadata`` are replaced, so each
test states where a host resolves and what the issuer serves.
"""

from __future__ import annotations

import ipaddress
import json
from dataclasses import dataclass, field

import httpx
import pytest

from hexgate_api.features.oauth import client_metadata

ISSUER = "https://idp.acme.example/realms/acme"
PUBLIC_IP = "93.184.216.34"


def discovery_document(issuer: str = ISSUER, **overrides) -> dict:
    document = {
        "issuer": issuer,
        "authorization_endpoint": f"{issuer}/protocol/openid-connect/auth",
        "token_endpoint": f"{issuer}/protocol/openid-connect/token",
        "jwks_uri": f"{issuer}/protocol/openid-connect/certs",
        "userinfo_endpoint": f"{issuer}/protocol/openid-connect/userinfo",
    }
    document.update(overrides)
    return {key: value for key, value in document.items() if value is not None}


@dataclass
class FakeIdp:
    # host -> addresses; a host missing here does not resolve.
    hosts: dict[str, list[str]] = field(default_factory=dict)
    document: dict = field(default_factory=discovery_document)
    status: int = 200
    requests: list[httpx.Request] = field(default_factory=list)

    async def resolve(self, host: str):
        return [ipaddress.ip_address(a) for a in self.hosts.get(host, [])]

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        body = json.dumps(self.document).encode()

        async def stream():
            yield body

        return httpx.Response(self.status, content=stream())


@pytest.fixture
def idp(monkeypatch) -> FakeIdp:
    fake = FakeIdp(hosts={"idp.acme.example": [PUBLIC_IP]})
    monkeypatch.setattr(client_metadata, "_resolve", fake.resolve)
    monkeypatch.setattr(
        client_metadata, "_transport", lambda: httpx.MockTransport(fake.handle)
    )
    return fake
