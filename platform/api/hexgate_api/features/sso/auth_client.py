"""The auth service's internal provider routes, as platform-api calls them.

auth holds each connection's client secret and runs the sign-in;
platform-api holds everything else. These routes are on the compose network
only, behind a bearer token, and auth answers them with a small fixed set of
codes. Any other answer, or no answer, is ``AuthUnavailable``: the caller
then changes nothing, rather than guessing what auth holds.
"""

from __future__ import annotations

import logging
from dataclasses import asdict, dataclass
from typing import Any, Literal

import httpx

from hexgate_api.settings import get_settings

_log = logging.getLogger(__name__)

TIMEOUT_SECONDS = 10.0


class AuthUnavailable(Exception):
    """auth did not answer, or answered with a code its contract does not have."""


class AuthProviderRefused(AuthUnavailable):
    """auth read the provider and refused it (``invalid_provider``)."""


class AuthSecretRequired(Exception):
    """auth has no secret it may reuse for this client: a new provider, or a
    changed issuer, client id or token endpoint, sent without one."""


@dataclass(frozen=True)
class OidcProviderConfig:
    """The body of auth's provider PUT for an OIDC IdP, in its field names.

    No ``userInfoEndpoint``: auth accepts it and does not store it.
    """

    issuer: str
    clientId: str
    authorizationEndpoint: str
    tokenEndpoint: str
    jwksEndpoint: str
    domain: str
    clientSecret: str | None = None

    def body(self) -> dict[str, str]:
        # Absent, not null, when there is no secret: auth then keeps its own.
        return {key: value for key, value in asdict(self).items() if value is not None}


@dataclass(frozen=True)
class SamlProviderConfig:
    """The body of auth's provider PUT for a SAML IdP, in its field names."""

    issuer: str
    entryPoint: str
    certificates: list[str]
    domain: str
    protocol: Literal["saml"] = "saml"

    def body(self) -> dict[str, Any]:
        return asdict(self)


type ProviderConfig = OidcProviderConfig | SamlProviderConfig


class AuthClient:
    def __init__(
        self,
        base_url: str,
        token: str,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._token = token
        self._transport = transport

    async def provider_exists(self, provider_id: str) -> bool:
        response = await self._send("GET", provider_id)
        if response.status_code == 200:
            return True
        if response.status_code == 404:
            return False
        raise self._unexpected(response)

    async def put_provider(self, provider_id: str, config: ProviderConfig) -> None:
        response = await self._send("PUT", provider_id, json=config.body())
        if response.status_code == 204:
            return
        if response.status_code == 400 and _code(response) == "secret_required":
            raise AuthSecretRequired
        unexpected = self._unexpected(response)
        if response.status_code == 400 and _code(response) == "invalid_provider":
            raise AuthProviderRefused
        raise unexpected

    async def delete_provider(self, provider_id: str) -> None:
        """Delete the provider; one auth does not have counts as deleted."""
        response = await self._send("DELETE", provider_id)
        if response.status_code not in (204, 404):
            raise self._unexpected(response)

    async def _send(self, method: str, provider_id: str, **kwargs) -> httpx.Response:
        # trust_env=False: auth is on the compose network, never via a proxy.
        async with httpx.AsyncClient(
            transport=self._transport,
            trust_env=False,
            timeout=TIMEOUT_SECONDS,
            follow_redirects=False,
        ) as client:
            try:
                return await client.request(
                    method,
                    f"{self._base_url}/internal/providers/{provider_id}",
                    headers={"Authorization": f"Bearer {self._token}"},
                    **kwargs,
                )
            except httpx.HTTPError as exc:
                _log.warning("auth %s provider %s failed: %r", method, provider_id, exc)
                raise AuthUnavailable from exc

    def _unexpected(self, response: httpx.Response) -> AuthUnavailable:
        # 401 means the two services hold different tokens; 400
        # invalid_provider means this side sent a body auth refuses. Both are
        # deploy or code bugs, so they are logged with the code.
        _log.error(
            "auth %s %s answered %s %s",
            response.request.method,
            response.request.url.path,
            response.status_code,
            _code(response),
        )
        return AuthUnavailable()


def _code(response: httpx.Response) -> str | None:
    try:
        body = response.json()
    except ValueError:
        return None
    return body.get("code") if isinstance(body, dict) else None


def get_auth_client() -> AuthClient:
    """FastAPI dependency; tests override it with a fake auth."""
    settings = get_settings()
    return AuthClient(settings.auth_internal_url, settings.auth_internal_token)
