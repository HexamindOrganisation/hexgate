"""Single-tenant demo bundle: serve the built dashboard same-origin + auto-login.

Wired into :mod:`main` only when ``HEXGATE_DEMO`` is truthy, so normal
``make platform-api`` / production runs are completely unaffected. The goal
is a throwaway, per-visitor container where:

  * the FastAPI app *also* serves the built React dashboard (``dist/``) from
    the same origin — so the ``hexgate_session`` cookie and the ``/v1`` WebSocket
    resolve without any CORS / cross-origin cookie config, behind a single
    public URL (e.g. one ``modal.forward(8000)`` tunnel); and

  * ``GET /v1/demo-login`` logs the seeded default user in (sets the session
    cookie) and redirects to the playground, so the visitor lands signed-in
    with no login wall. There is exactly one org / user / project in the
    container's fresh SQLite (created by ``ensure_default_seed`` at startup),
    so "log in as the default user" is unambiguous; and

  * ``/v1/assistant/*`` is forwarded to the policy assistant
    (``HEXGATE_ASSISTANT_UPSTREAM``, default ``http://127.0.0.1:8090``), because
    the dashboard posts turns to its own origin and no nginx stands in front of
    the demo.

Container dies → SQLite + the ephemeral org/project evaporate. Nothing to
garbage-collect in a shared database.

⚠️  SECURITY: when enabled, ``/v1/demo-login`` grants a passwordless session for
the seeded admin (superuser). This is intentional for a *throwaway, single-user
container* but would be an account-takeover hole on any persistent/real
deployment that ran the default seed. Only ever set ``HEXGATE_DEMO`` on an
ephemeral demo container — never on the real platform. The lifespan logs a loud
warning when it's on.
"""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator, Mapping

import httpx
from fastapi import FastAPI, Request, Response, status
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse
from starlette.background import BackgroundTask
from starlette.requests import ClientDisconnect

from hexgate_api.core.spa import mount_spa

_log = logging.getLogger(__name__)

# The assistant's nginx block in prod (platform/nginx/hexgate-prod.conf:76-82).
_ASSISTANT_PREFIX = "/v1/assistant/"
ASSISTANT_ROUTE = _ASSISTANT_PREFIX + "{path:path}"
_UPSTREAM_ENV = "HEXGATE_ASSISTANT_UPSTREAM"
_DEFAULT_UPSTREAM = "http://127.0.0.1:8090"
MAX_BODY_BYTES = 1024 * 1024
_READ_TIMEOUT_SECONDS = 330.0
_CONNECT_TIMEOUT_SECONDS = 5.0
_FORWARDED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]
_FORWARDED_REQUEST_HEADERS = ("authorization", "content-type")
_RETURNED_RESPONSE_HEADERS = ("content-type", "cache-control", "www-authenticate")
UNREACHABLE_CODE = "assistant_unreachable"
TOO_LARGE_CODE = "request_too_large"
_NOT_FOUND_BODY = {"detail": "Not Found"}


class _BodyTooLarge(Exception):
    pass


def assistant_upstream() -> str:
    """The assistant's base URL; empty counts as unset, like ``Settings``."""
    raw = os.environ.get(_UPSTREAM_ENV, "").strip()
    return raw.rstrip("/") or _DEFAULT_UPSTREAM


def _assistant_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=httpx.Timeout(_READ_TIMEOUT_SECONDS, connect=_CONNECT_TIMEOUT_SECONDS),
        trust_env=False,
    )


def _refusal(status_code: int, code: str) -> JSONResponse:
    return JSONResponse({"detail": {"code": code}}, status_code=status_code)


def _picked(headers: Mapping[str, str], names: tuple[str, ...]) -> dict[str, str]:
    return {name: value for name in names if (value := headers.get(name)) is not None}


async def _read_capped(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit:
        raise _BodyTooLarge
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > limit:
            raise _BodyTooLarge
    return bytes(body)


async def _relay(upstream: httpx.Response) -> AsyncIterator[bytes]:
    try:
        async for chunk in upstream.aiter_bytes():
            yield chunk
    finally:
        await upstream.aclose()


class AssistantProxy:
    """Forwards one request to the assistant and streams its answer back as it arrives."""

    def __init__(self, client: httpx.AsyncClient, upstream: str) -> None:
        self._client = client
        self._upstream = httpx.URL(upstream)

    async def forward(self, request: Request) -> Response:
        try:
            body = await _read_capped(request, MAX_BODY_BYTES)
        except _BodyTooLarge:
            return _refusal(status.HTTP_413_CONTENT_TOO_LARGE, TOO_LARGE_CODE)
        except ClientDisconnect:
            _log.debug("client left before sending its assistant request body")
            return Response(status_code=status.HTTP_400_BAD_REQUEST)
        target = self._target(request)
        if not target.path.startswith(_ASSISTANT_PREFIX):
            return JSONResponse(_NOT_FOUND_BODY, status_code=status.HTTP_404_NOT_FOUND)
        outgoing = self._client.build_request(
            request.method,
            target,
            headers=_picked(request.headers, _FORWARDED_REQUEST_HEADERS),
            content=body,
        )
        try:
            upstream = await self._client.send(outgoing, stream=True)
        except httpx.TransportError as exc:
            _log.warning("assistant unreachable at %s: %r", self._upstream, exc)
            return _refusal(status.HTTP_502_BAD_GATEWAY, UNREACHABLE_CODE)
        return StreamingResponse(
            _relay(upstream),
            status_code=upstream.status_code,
            headers=_picked(upstream.headers, _RETURNED_RESPONSE_HEADERS),
            background=BackgroundTask(upstream.aclose),
        )

    def _target(self, request: Request) -> httpx.URL:
        raw_path: bytes = request.scope["raw_path"]
        query: bytes = request.scope["query_string"]
        return self._upstream.copy_with(
            raw_path=raw_path + (b"?" + query if query else b"")
        )


def enable_demo(
    app: FastAPI, assistant_client: httpx.AsyncClient | None = None
) -> None:
    """Attach the demo-login route + SPA static serving to ``app``.

    MUST be called *after* ``app.include_router(v1)`` so the ``/v1`` API and
    WebSocket routes are matched before the catch-all SPA fallback. Starlette
    matches routes in registration order, so registering this last is what
    keeps ``/v1/*`` from being shadowed by ``index.html``.

    The same-origin SPA serving is shared with production via
    :func:`spa.mount_spa`; the only demo-specific addition is the passwordless
    ``/v1/demo-login`` below. The assistant route also has to come before
    ``mount_spa``, or the SPA's GET catch-all answers ``/v1/assistant/health``.

    ``assistant_client`` replaces the forwarding client, in tests.
    """

    # ----- auto-login -----------------------------------------------------
    @app.get("/v1/demo-login", include_in_schema=False)
    async def demo_login() -> Response:
        """Mint a session cookie for the seeded default user and land on /playground.

        Reuses the platform's real auth backend (JWT strategy + the exact
        cookie attributes from ``auth.cookie_transport``) so the issued cookie
        is indistinguishable from a normal password login — the dashboard's
        ``ws_require_org_member`` accepts it unchanged.
        """
        from hexgate_api.features.auth.service import cookie_transport, get_jwt_strategy
        from hexgate_api.core.db import async_session_factory
        from hexgate_api.models import User
        from hexgate_api.constants import DEFAULT_USER_ID

        async with async_session_factory() as session:
            user = await session.get(User, DEFAULT_USER_ID)
            if user is None:  # seed disabled (HEXGATE_SEED=skip) — nothing to log into
                return RedirectResponse(url="/", status_code=303)
            token = await get_jwt_strategy().write_token(user)

        # Set the cookie from the platform's real CookieTransport config
        # (name / ttl / secure / samesite / …) so it never drifts from how a
        # normal password login sets it.
        resp = RedirectResponse(url="/playground", status_code=303)
        resp.set_cookie(
            key=cookie_transport.cookie_name,
            value=token,
            max_age=cookie_transport.cookie_max_age,
            path=cookie_transport.cookie_path,
            domain=cookie_transport.cookie_domain,
            secure=cookie_transport.cookie_secure,
            httponly=cookie_transport.cookie_httponly,
            samesite=cookie_transport.cookie_samesite,
        )
        return resp

    # ----- policy assistant -----------------------------------------------
    proxy = AssistantProxy(
        assistant_client or _assistant_client(), assistant_upstream()
    )
    app.add_api_route(
        ASSISTANT_ROUTE,
        proxy.forward,
        methods=_FORWARDED_METHODS,
        include_in_schema=False,
    )

    # ----- static SPA -----------------------------------------------------
    # Same-origin dashboard serving, shared with the production path.
    mount_spa(app)
