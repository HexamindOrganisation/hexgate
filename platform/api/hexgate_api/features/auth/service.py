"""FastAPI Users wiring — registration, login, cookie sessions.

This module owns the human-side auth surface: ``POST /v1/auth/register``,
cookie login/logout, password reset (Phase 3b later), and the
``current_active_user`` / ``current_active_user_optional`` dependencies
the rest of the route table consumes.

The two auth surfaces (humans via cookie, machines via biscuit) stay
separate by design — biscuits live in ``deps/tokens.py``
(``_validate_sdk_token`` / ``require_project``); this module never touches
them.

ID type is ``str`` (UUID-formatted) rather than ``uuid.UUID`` so the
column types stay aligned with the rest of our str-keyed SQLModel
tables. FastAPI Users is generic over the ID type — both
``SQLAlchemyUserDatabase`` and ``FastAPIUsers`` accept the parametrised
form ``[User, str]`` without any extra adapter code.
"""

from __future__ import annotations

import hashlib
import logging
import os
from collections.abc import AsyncGenerator, Awaitable, Iterator
from contextlib import contextmanager
from typing import Any

import httpx
import jwt
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.security import OAuth2PasswordRequestForm
from fastapi_users import BaseUserManager, FastAPIUsers, schemas
from fastapi_users.authentication import (
    AuthenticationBackend,
    CookieTransport,
    JWTStrategy,
)
from fastapi_users.db import SQLAlchemyUserDatabase
from fastapi_users.exceptions import UserInactive, UserNotExists
from fastapi_users.jwt import generate_jwt
from httpx_oauth.clients.google import GoogleOAuth2
from httpx_oauth.exceptions import HTTPXOAuthError
from httpx_oauth.oauth2 import OAuth2Token
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.core.db import get_session
from hexgate_api.core.mailer import _redact_email, get_email_sender
from hexgate_api.features.sso.enforcement import (
    domain_provider,
    enforcing_provider,
    required_provider,
)
from hexgate_api.models import OAuthAccount, User
from hexgate_api.settings import get_settings

logger = logging.getLogger("hexgate.platform.auth")


# ---------------------------------------------------------------------------
# Pydantic schemas — wire shapes for register / read / update
# ---------------------------------------------------------------------------


class UserRead(schemas.BaseUser[str]):
    """What clients see on ``GET /v1/users/me`` and the register response.

    Inherits ``id`` / ``email`` / ``is_active`` / ``is_superuser`` /
    ``is_verified`` from the FastAPI Users base. ``hashed_password`` is
    intentionally NOT exposed — schemas.BaseUser excludes it.
    """


class UserCreate(schemas.BaseUserCreate):
    """Body of ``POST /v1/auth/register`` — just ``email`` + ``password``.

    Extra fields the model carries (``is_active``, ``is_superuser``) are
    server-controlled and ignored if a client tries to send them.
    """


class UserUpdate(schemas.BaseUserUpdate):
    """Body of ``PATCH /v1/users/me`` — limited self-service updates."""


# ---------------------------------------------------------------------------
# Database adapter + user manager
# ---------------------------------------------------------------------------


async def get_user_db(
    session: AsyncSession = Depends(get_session),
) -> AsyncGenerator[SQLAlchemyUserDatabase, None]:
    """Yield the FastAPI Users SQLAlchemy adapter bound to a per-request session.

    Same ``get_session`` every other route handler uses — one async
    session per request, scoped to the dependency-injection lifecycle.
    Passes ``oauth_account_table=OAuthAccount`` so the adapter can write
    OAuth links (Phase 3c) into the same DB transaction as the User
    upsert during the OAuth callback flow.
    """
    yield SQLAlchemyUserDatabase(session, User, OAuthAccount)


def _session_secret() -> str:
    """Derive a stable session-JWT secret from the platform's signing key.

    Lazy import of the ``core.keystore`` singleton (read at call time) so a
    test swap of ``core.keystore.keystore`` is picked up. Domain-separation
    prefix keeps this distinct from any other key derivation off the same
    root. Rotating the keystore invalidates every session — that's the right
    blast radius.
    """
    from hexgate_api.core.keystore import keystore

    return hashlib.sha256(
        b"hexagate-session-v1:" + keystore._private_key_bytes()
    ).hexdigest()


_SESSION_TTL_SECONDS = 7 * 24 * 3600  # 7 days; rolling refresh comes later


def _dashboard_url() -> str:
    """Base URL the verify/reset emails render their magic links against.

    ``Settings.dashboard_url``, which production points at the hosted
    dashboard and dev leaves at the Vite server on localhost:5173. Settings
    strips the trailing slash, so f"{url}/path" always renders cleanly.
    """
    return get_settings().dashboard_url


def _cookie_secure() -> bool:
    """Whether to set the ``Secure`` flag on session + CSRF cookies.

    Default is ``False`` so ``make platform-api`` works over plain HTTP
    on localhost (a Secure cookie is silently dropped by every browser
    on http://). Production deployments behind an HTTPS terminator MUST
    set ``HEXGATE_COOKIE_SECURE=1`` (or ``true``/``yes``/``on``) — without
    it, a hostile network can sniff or strip the session cookie on the
    first request that drops back to HTTP.

    Truthy values: ``1``, ``true``, ``yes``, ``on`` (case-insensitive).
    Everything else, including unset, evaluates to ``False``.
    """
    return os.environ.get("HEXGATE_COOKIE_SECURE", "").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )


class UserManager(BaseUserManager[User, str]):
    """User lifecycle hooks (register / login / password reset).

    Phase 3a wires the structural pieces but leaves the email-sending
    hooks as info-level logs — Phase 3b plugs Resend in. ``parse_id``
    is the only protocol method we MUST override for str IDs (the
    default expects uuid.UUID).
    """

    # The token secrets sign reset / verify links. Lazy via @property
    # so the keystore can be patched in tests without restamping these
    # at module import time.
    @property
    def reset_password_token_secret(self) -> str:  # type: ignore[override]
        return _session_secret()

    @property
    def verification_token_secret(self) -> str:  # type: ignore[override]
        return _session_secret()

    def parse_id(self, value: Any) -> str:
        """ID is a str. FastAPI Users calls this on path-string IDs."""
        return str(value)

    async def _update(self, user: User, update_dict: dict[str, Any]) -> User:
        """Every change a user makes to their account: profile, reset, verify.

        Refused when the account changed since this request read it. A risen
        ``session_epoch``: the SSO exchange gave it to the address's owner, and
        a late email or password change would take it back. A new email: a
        verify token for the old address would mark the new one verified. The
        row stays locked until the update commits, so neither can slip in
        between.
        """
        read = (user.email, user.session_epoch)
        await self.user_db.session.refresh(user, with_for_update=True)
        if (user.email, user.session_epoch) != read:
            raise HTTPException(status_code=409, detail="account changed, try again")
        return await super()._update(user, update_dict)

    # --- Users who must sign in through their company's IdP -----------------
    # Every way to a session, or to an account that could get one, that is not
    # the IdP refuses them. Existing sessions are left to expire.

    async def _refuse_if_sso_required(self, email: str, user: User | None) -> None:
        """400 ``sso_required`` with the provider, for the page to start SSO."""
        self._refuse(await required_provider(self.user_db.session, email, user))

    @staticmethod
    def _refuse(provider_id: str | None) -> None:
        if provider_id is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"code": "sso_required", "provider_id": provider_id},
            )

    async def authenticate(self, credentials: OAuth2PasswordRequestForm) -> User | None:
        """Password login. On an enforced domain, refused before the password is
        checked. Elsewhere an SSO user is told so only once it is right: before,
        the answer would tell anyone which addresses use SSO."""
        # While SSO is off, spare every login the extra lookup.
        if get_settings().sso_enabled:
            email = credentials.username
            holder = await self._find(self.get_by_email(email))
            self._refuse(await enforcing_provider(self.user_db.session, email, holder))
        user = await super().authenticate(credentials)
        if user is not None:
            await self._refuse_if_sso_required(user.email, user)
        return user

    async def request_password_reset(self, email: str, request: Request) -> None:
        """Mail a reset link if this email has an account that may use one.

        The answer never tells which addresses have an account, nor which of
        them use SSO. On an enforced domain every address is refused alike, but
        for the break-glass owner's; elsewhere an SSO user gets no mail and the answer of an unknown address.
        """
        user = await self._find(self.get_by_email(email))
        self._refuse(await enforcing_provider(self.user_db.session, email, user))
        if user is None or await required_provider(self.user_db.session, email, user):
            return
        try:
            await self.forgot_password(user, request)
        except UserInactive:
            pass

    async def update(
        self,
        user_update: schemas.BaseUserUpdate,
        user: User,
        safe: bool = False,
        request: Request | None = None,
    ) -> User:
        """Nobody leaves an email on a verified domain. An SSO user moved to a
        personal one would pass every check here and outlive a disable at the
        IdP; anyone about to be removed from the org could take the record of
        it to the new address, and join again by SSO with the old one."""
        if user_update.email is not None and user_update.email != user.email:
            self._refuse(await domain_provider(self.user_db.session, user))
        return await super().update(user_update, user, safe=safe, request=request)

    async def oauth_callback(
        self,
        oauth_name: str,
        access_token: str,
        account_id: str,
        account_email: str,
        *args: Any,
        **kwargs: Any,
    ) -> User:
        """Google sign-in, refused before it links or creates anything.

        The browser is here by navigation, so it is sent on to the page that
        starts SSO rather than shown a JSON error.
        """
        # The user fastapi-users is about to pick, looked up in its order.
        user = await self._find(
            self.get_by_oauth_account(oauth_name, account_id)
        ) or await self._find(self.get_by_email(account_email))
        email = account_email if user is None else user.email
        provider_id = await required_provider(self.user_db.session, email, user)
        if provider_id is not None:
            raise HTTPException(
                status_code=status.HTTP_303_SEE_OTHER,
                headers={"location": f"{_dashboard_url()}/sso/start/{provider_id}"},
            )
        return await super().oauth_callback(
            oauth_name, access_token, account_id, account_email, *args, **kwargs
        )

    @staticmethod
    async def _find(lookup: Awaitable[User]) -> User | None:
        try:
            return await lookup
        except UserNotExists:
            return None

    async def on_after_register(
        self, user: User, request: Request | None = None
    ) -> None:
        """Hook after a successful ``POST /v1/auth/register``.

        Two things happen on first registration:

          1. Log it. Operators tail stderr for "user registered" lines
             during demos; later this becomes a webhook.
          2. **Create a personal "default" Org** owned by the new
             user so the dashboard never lands on an empty
             "no orgs yet" state. The org's slug is derived from the
             email prefix with collision fallback (see
             :func:`hexgate_api.features.orgs.service._generate_unique_org_slug`).

        Caveat: FastAPI-Users commits the User row BEFORE calling this
        hook. The two writes are therefore NOT in one transaction — if
        the org-create fails here the user row stays committed and the
        account lands without an org. The repair path in
        ``GET /v1/orgs`` (``api_list_orgs``) covers that case by
        invoking :func:`ensure_personal_default_org` lazily for any
        orgless user, so the hook is best-effort eager bootstrap and
        the listing endpoint is the recovery net.

        Verification stays separate — registering and verifying are
        decoupled so the dashboard can gate destructive actions on
        ``is_verified`` at its own moment and call
        ``POST /auth/request-verify-token`` independently.
        """
        from hexgate_api.features.orgs.service import ensure_personal_default_org

        # Redact the email — same PII rule the mailer error path uses
        # (al***@domain). User id is the durable handle for support.
        logger.info("user registered: %s (id=%s)", _redact_email(user.email), user.id)
        # ``self.user_db.session`` is the same async session the User
        # insert used — but FastAPI-Users has already committed it by
        # the time we get here. Idempotency guarantees of the helper
        # mean a retried registration after a transient error still
        # doesn't create duplicate default orgs.
        session = self.user_db.session  # SQLAlchemyUserDatabase exposes this
        await ensure_personal_default_org(session, user)

    async def on_after_forgot_password(
        self, user: User, token: str, request: Request | None = None
    ) -> None:
        """Hook when a password reset is requested.

        Sends a magic-link email containing ``token`` so the recipient
        can land on the dashboard's reset form pre-loaded with it. The
        link URL is rendered from ``HEXGATE_DASHBOARD_URL`` (defaults
        to localhost:5173 for dev). Dev mode prints the email to stderr
        via :class:`StderrEmailSender`; production swaps in a real
        provider via :func:`mailer.set_email_sender`.
        """
        link = f"{_dashboard_url()}/reset-password/{token}"
        body = (
            f"Hi {user.email},\n\n"
            f"Someone requested a password reset for your Hexgate account.\n"
            f"If that was you, use this link within the next hour:\n\n"
            f"    {link}\n\n"
            f"If it wasn't you, ignore this email — your password stays put.\n"
        )
        try:
            await get_email_sender().send(
                to=user.email,
                subject="Reset your Hexgate password",
                body=body,
            )
        except Exception:
            # Mailer logs with the recipient redacted; we just need to
            # stop the exception from 5xx-ing /v1/auth/forgot-password.
            # User can request a new link; operator sees the mailer log.
            logger.exception("password-reset email could not be sent")

    async def on_after_request_verify(
        self, user: User, token: str, request: Request | None = None
    ) -> None:
        """Hook when a verification email is requested.

        Same shape as the reset flow: mints a token, mails a dashboard
        link that consumes it. ``HEXGATE_DASHBOARD_URL`` controls the
        host.
        """
        link = f"{_dashboard_url()}/verify-email/{token}"
        body = (
            f"Hi {user.email},\n\n"
            f"Welcome to Hexgate. Click this link to verify your email:\n\n"
            f"    {link}\n\n"
            f"Unverified accounts can sign in but won't be able to invite\n"
            f"teammates or mint API tokens until verification completes.\n"
        )
        try:
            await get_email_sender().send(
                to=user.email,
                subject="Verify your Hexgate account",
                body=body,
            )
        except Exception:
            # Don't 5xx /v1/auth/request-verify-token over a Resend
            # outage — the user can retry from the dashboard banner.
            logger.exception("verification email could not be sent")


async def get_user_manager(
    user_db: SQLAlchemyUserDatabase = Depends(get_user_db),
) -> AsyncGenerator[UserManager, None]:
    yield UserManager(user_db)


# ---------------------------------------------------------------------------
# Authentication backend — cookie transport + JWT strategy
# ---------------------------------------------------------------------------


# One set of session-cookie settings for both transports below, so a Google
# sign-in and a password sign-in can never set different cookies.
_SESSION_COOKIE: dict[str, Any] = {
    "cookie_name": "hexgate_session",
    "cookie_max_age": _SESSION_TTL_SECONDS,
    # ``Secure`` would refuse the cookie over plain HTTP — fine in prod
    # (HTTPS terminator in front), wrong for ``make platform-api`` which
    # serves on localhost over HTTP. ``HEXGATE_COOKIE_SECURE=1`` flips
    # the flag on for production; default is off for dev ergonomics.
    "cookie_secure": _cookie_secure(),
    "cookie_httponly": True,
    # ``lax`` — strict breaks OAuth redirects when we add Google sign-in
    # (Phase 3c). The OWASP recommendation for general use is lax.
    "cookie_samesite": "lax",
}

cookie_transport = CookieTransport(**_SESSION_COOKIE)


class _SessionJWTStrategy(JWTStrategy[User, str]):
    """The stock strategy, plus the user's ``session_epoch``, so that raising
    the epoch ends every session issued before.

    ``user`` is the row the sign-in itself read. A password login still
    hashing while the epoch is raised therefore writes the old epoch, where an
    issue time would have passed for a newer session.
    """

    async def write_token(self, user: User) -> str:
        claims = {
            "sub": user.id,
            "aud": self.token_audience,
            "epoch": user.session_epoch,
        }
        return generate_jwt(
            claims, self.encode_key, self.lifetime_seconds, algorithm=self.algorithm
        )

    async def read_token(
        self, token: str | None, user_manager: BaseUserManager[User, str]
    ) -> User | None:
        user = await super().read_token(token, user_manager)
        if token is None or user is None:
            return None
        # The signature was checked above. A session issued before this claim
        # existed carries none, and is of epoch 0.
        claims = jwt.decode(token, options={"verify_signature": False})
        return user if claims.get("epoch", 0) == user.session_epoch else None


def get_jwt_strategy() -> JWTStrategy:
    return _SessionJWTStrategy(
        secret=_session_secret(), lifetime_seconds=_SESSION_TTL_SECONDS
    )


def get_sso_jwt_strategy() -> JWTStrategy:
    """An SSO sign-in's session: shorter, so an IdP disable reaches it.

    Same secret and audience as :func:`get_jwt_strategy`, so
    ``current_active_user`` reads both.
    """
    return _SessionJWTStrategy(
        secret=_session_secret(),
        lifetime_seconds=get_settings().sso_session_ttl_seconds,
    )


def sso_cookie_transport() -> CookieTransport:
    """The session cookie, expiring with the SSO token rather than in 7 days."""
    ttl = get_settings().sso_session_ttl_seconds
    return CookieTransport(**_SESSION_COOKIE | {"cookie_max_age": ttl})


auth_backend = AuthenticationBackend(
    name="cookie",
    transport=cookie_transport,
    get_strategy=get_jwt_strategy,
)


class _OAuthCookieTransport(CookieTransport):
    """Redirect top-level OAuth callbacks to the dashboard after setting the cookie.

    The stock transport answers a login with ``204``: right for the
    dashboard's ``fetch`` to /v1/auth/cookie/login, wrong for the Google
    callback, which the browser reaches as a navigation from Google. A
    navigation that ends in 204 is dropped, so the user stayed on Google's
    page, signed in without knowing it (#562).
    """

    async def get_login_response(self, token: str) -> Response:
        # Through the public method, so the cookie is set exactly as for a
        # password login; only the status and the target change.
        response = await super().get_login_response(token)
        response.status_code = status.HTTP_303_SEE_OTHER
        response.headers["location"] = _dashboard_url()
        return response


oauth_cookie_transport = _OAuthCookieTransport(**_SESSION_COOKIE)

# Google sign-in only: same cookie and JWT strategy as ``auth_backend``, but
# its login answers with a redirect. Not in ``FastAPIUsers``' backend list:
# it authenticates nothing on its own. Its name is part of the callback's
# route name (``oauth:google.oauth-cookie.callback``). Only fastapi-users
# looks that name up, to build the callback URL from the same router, so
# the path stays /v1/auth/google/callback and renaming the backend is safe.
oauth_auth_backend = AuthenticationBackend(
    name="oauth-cookie",
    transport=oauth_cookie_transport,
    get_strategy=get_jwt_strategy,
)


# ---------------------------------------------------------------------------
# FastAPIUsers instance + the dependencies the rest of the API consumes
# ---------------------------------------------------------------------------


fastapi_users = FastAPIUsers[User, str](
    get_user_manager,
    [auth_backend],
)


# Returns the current ``User`` row or raises 401. Used by ``GET /v1/users/me``
# and (Phase 3a) consulted by ``require_user`` before the X-Dev-User fallback.
current_active_user = fastapi_users.current_user(active=True)

# Returns the current ``User`` or ``None`` (no raise) — the variant
# ``require_user`` actually uses, so it can fall back to X-Dev-User
# during the transition without a try/except.
current_active_user_optional = fastapi_users.current_user(active=True, optional=True)


# ---------------------------------------------------------------------------
# Phase 3c — Google OAuth
#
# The OAuth router is mounted conditionally — only when the operator has
# set HEXGATE_GOOGLE_CLIENT_ID + HEXGATE_GOOGLE_CLIENT_SECRET. That keeps
# `make platform-api` working out of the box without any Google Cloud
# Console setup, and turns OAuth on as a single env flip when ready.
# ---------------------------------------------------------------------------


def _oauth_state_secret() -> str:
    """Derive the OAuth state-token signing secret from the keystore.

    Same domain-separated SHA-256 trick as :func:`_session_secret`, with
    a distinct prefix so the same keystore can't be exploited via
    cross-purpose tokens. State tokens are short-lived (the lifetime of
    one authorize/callback round trip) so rotation cost is essentially
    zero — a key rotation invalidates any pending OAuth flows, which is
    exactly what you'd want.
    """
    from hexgate_api.core.keystore import keystore

    return hashlib.sha256(
        b"hexagate-oauth-state-v1:" + keystore._private_key_bytes()
    ).hexdigest()


# What the sign-in page gets in ``?error=`` when Google sign-in fails. One
# stable code: Google's own wording stays in the log, never in the URL.
GOOGLE_SIGNIN_FAILED = "google_signin_failed"

# How much of the error's message, and of Google's body, goes into the log line.
_GOOGLE_ERROR_LOG_LIMIT = 2048


class _GoogleSignInFailed(HTTPException):
    """A 303 back to the dashboard's sign-in page with ``GOOGLE_SIGNIN_FAILED``.

    Raised as an exception because the failing calls sit inside
    fastapi-users' callback route and its token dependency, which we do
    not own; FastAPI's default handler turns it into the redirect.
    """

    def __init__(self) -> None:
        super().__init__(
            status_code=status.HTTP_303_SEE_OTHER,
            headers={
                "location": f"{_dashboard_url()}/sign-in?error={GOOGLE_SIGNIN_FAILED}"
            },
        )


@contextmanager
def _google_call(step: str, *secrets: str) -> Iterator[None]:
    """Turn a failed call to Google into one WARNING line and a redirect.

    The line holds the error class, the class of the error it wraps
    (``cause``), its message, and Google's status and body. A timeout or a
    refused connection has no response and a timeout's message is empty;
    at the token exchange httpx_oauth also wraps it in
    ``GetAccessTokenError``, so ``cause`` (``ReadTimeout``) is then the only
    reason. At the profile step the httpx error is logged as itself, with
    ``cause=None``. Each failed callback logs its own line, with no dedup
    or sampling: a retry is how we read Google's reason.
    ``secrets`` (the code, the access token, the client secret) are masked
    in the message and the body before each is cut to 2 KB, so a cut cannot
    leave half of one behind.
    """

    def masked(text: str) -> str:
        for secret in secrets:
            if secret:
                text = text.replace(secret, "[redacted]")
        return text[:_GOOGLE_ERROR_LOG_LIMIT]

    try:
        yield
    except (HTTPXOAuthError, httpx.HTTPError) as e:
        response: httpx.Response | None = getattr(e, "response", None)
        logger.warning(
            "google sign-in failed at %s: %s cause=%s message=%r status=%s body=%r",
            step,
            type(e).__name__,
            type(e.__cause__).__name__ if e.__cause__ is not None else None,
            masked(str(e)),
            response.status_code if response is not None else None,
            masked(response.text) if response is not None else "",
        )
        raise _GoogleSignInFailed() from e


class _GoogleOAuth2(GoogleOAuth2):
    """Google's client, failing a sign-in with a log line and a redirect.

    Without it, an error from Google's token or profile endpoint reaches the
    browser as a bare 500 and Google's reason is lost (#559).
    ``get_profile`` lets raw ``httpx`` transport errors through, so they are
    caught alongside the library's own.
    """

    async def get_access_token(
        self, code: str, redirect_uri: str, code_verifier: str | None = None
    ) -> OAuth2Token:
        with _google_call("token exchange", code, self.client_secret):
            return await super().get_access_token(code, redirect_uri, code_verifier)

    async def get_id_email(self, token: str) -> tuple[str, str | None]:
        with _google_call("profile", token, self.client_secret):
            return await super().get_id_email(token)


def build_google_oauth_router() -> APIRouter | None:
    """Return the Google OAuth router if env-configured, else ``None``.

    Two endpoints get mounted:
      * ``GET /authorize`` → returns the Google consent URL with a
        state token the SDK / dashboard then redirects the user to.
      * ``GET /callback``  → handles Google's redirect back, exchanges
        the code for tokens, upserts the User + OAuthAccount, and
        issues the same ``hexgate_session`` cookie a password login
        would have set, then ``303``s the browser to the dashboard
        (``oauth_auth_backend``).

    ``associate_by_email=True``: if a Google account's email matches an
    existing User (from email/password registration), link the OAuth
    account onto that user instead of creating a duplicate row. Stops
    "you already have an account" deadends on first Google sign-in for
    users who used email/password earlier.

    ``is_verified_by_default=True``: a user that successfully completed
    Google OAuth has, by definition, a verified email — Google verified
    it for us. Skip the platform's own verify-email step in that case.

    Env vars are read at call time (not module import) so tests can
    monkeypatch them before the lifespan triggers this builder.
    """
    client_id = os.environ.get("HEXGATE_GOOGLE_CLIENT_ID")
    client_secret = os.environ.get("HEXGATE_GOOGLE_CLIENT_SECRET")
    if not (client_id and client_secret):
        return None
    google_client = _GoogleOAuth2(client_id, client_secret)
    return fastapi_users.get_oauth_router(
        google_client,
        oauth_auth_backend,
        _oauth_state_secret(),
        associate_by_email=True,
        is_verified_by_default=True,
        # FastAPI Users defaults the CSRF cookie to ``secure=True`` (HTTPS
        # only). That breaks ``make platform-api`` over localhost HTTP +
        # tests over http://testserver — the browser sets the cookie but
        # never sends it back on /callback, so state verification fails.
        # Track the session cookie's flag: ``HEXGATE_COOKIE_SECURE=1``
        # flips both on in production, neither in dev.
        csrf_token_cookie_secure=_cookie_secure(),
    )
