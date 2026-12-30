"""SSO routes: an org owner's connection setup, and the sign-in's two steps.

Every route answers 404 until ``HEXGATE_SSO_ENABLED`` is set, before any
other check. Cookie sessions only: ``require_user`` refuses OAuth tokens on
the owner's unmarked routes.
"""

from __future__ import annotations

from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.routing import APIRoute
from sqlmodel.ext.asyncio.session import AsyncSession

from hexgate_api.core.db import get_session
from hexgate_api.deps.org import require_org_owner
from hexgate_api.deps.origin import require_dashboard_origin
from hexgate_api.features.auth.service import (
    get_sso_jwt_strategy,
    sso_cookie_transport,
)
from hexgate_api.features.oauth.client_metadata import (
    NotPublicError,
    PublicFetchError,
)
from hexgate_api.features.sso.auth_client import (
    AuthClient,
    AuthUnavailable,
    get_auth_client,
)
from hexgate_api.features.sso.domains import (
    DomainNotAllowed,
    DomainNotClaimed,
    DomainTaken,
    TooManyDomains,
    TxtNotFound,
    email_domain,
    has_verified_domain,
    route,
    verify_domain,
)
from hexgate_api.features.sso.enforcement import (
    BreakGlassNotOwner,
    BreakGlassRequired,
    set_enforcement,
)
from hexgate_api.features.sso.exchange import ExchangeRefused, exchange
from hexgate_api.features.sso.jwks import JwksCache, get_jwks
from hexgate_api.features.sso.saml import SamlMetadataError
from hexgate_api.features.sso.service import (
    SecretRequired,
    delete_connection,
    find_connection,
    put_connection,
    read_connection,
)
from hexgate_api.models import OrganizationMember, User
from hexgate_api.schemas import (
    SsoConnectionPatch,
    SsoConnectionPut,
    SsoConnectionRead,
    SsoDiscovered,
    SsoDomainVerified,
    SsoExchange,
    SsoSamlConnectionPut,
)
from hexgate_api.settings import get_settings


class _SsoRoute(APIRoute):
    """Answers 404 while SSO is off, before FastAPI reads the body.

    A dependency would run too late: FastAPI parses a JSON body before any
    dependency, so a malformed PUT would get its 422 and show the route exists.
    """

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def gated(request: Request) -> Response:
            if not get_settings().sso_enabled:
                raise HTTPException(status_code=404, detail="Not Found")
            return await handler(request)

        return gated


router = APIRouter(prefix="/orgs/{org_id}/sso", tags=["sso"], route_class=_SsoRoute)
# The sign-in's routes, for anyone: no session exists yet.
sign_in_router = APIRouter(prefix="/auth/sso", tags=["sso"], route_class=_SsoRoute)

_NO_CONNECTION = HTTPException(status_code=404, detail={"code": "sso_not_configured"})
_AUTH_UNAVAILABLE = HTTPException(
    status_code=503, detail={"code": "sso_auth_unavailable"}
)


def _domain_taken(exc: DomainTaken) -> HTTPException:
    return HTTPException(
        status_code=409, detail={"code": "sso_domain_taken", "domain": exc.domain}
    )


@router.get("")
async def api_get_sso(
    org_id: str,
    _: tuple[User, OrganizationMember] = Depends(require_org_owner),
    session: AsyncSession = Depends(get_session),
    auth: AuthClient = Depends(get_auth_client),
) -> SsoConnectionRead:
    conn = await find_connection(session, org_id)
    if conn is None:
        raise _NO_CONNECTION
    try:
        exists = await auth.provider_exists(conn.provider_id)
    except AuthUnavailable:
        # Never needs_secret on a guess: that would ask for a secret auth has.
        raise _AUTH_UNAVAILABLE from None
    return await read_connection(session, conn, needs_secret=not exists)


@router.put(
    "",
    # The owner check first, so who is calling is decided before the Origin.
    dependencies=[Depends(require_org_owner), Depends(require_dashboard_origin)],
)
async def api_put_sso(
    org_id: str,
    body: SsoConnectionPut | SsoSamlConnectionPut,
    membership: tuple[User, OrganizationMember] = Depends(require_org_owner),
    session: AsyncSession = Depends(get_session),
    auth: AuthClient = Depends(get_auth_client),
) -> SsoConnectionRead:
    user, _ = membership
    try:
        conn = await put_connection(session, org_id, body, user.id, auth)
    except TooManyDomains:
        raise HTTPException(
            status_code=422, detail={"code": "sso_too_many_domains"}
        ) from None
    except SecretRequired:
        raise HTTPException(
            status_code=422, detail={"code": "sso_secret_required"}
        ) from None
    except SamlMetadataError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "sso_invalid_saml_metadata", "message": str(exc)},
        ) from None
    except NotPublicError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "sso_issuer_not_public", "message": str(exc)},
        ) from None
    except PublicFetchError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "sso_discovery_failed", "message": str(exc)},
        ) from None
    except DomainNotAllowed as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "sso_domain_not_allowed", "domain": exc.domain},
        ) from None
    except DomainTaken as exc:
        raise _domain_taken(exc) from None
    except AuthUnavailable:
        raise _AUTH_UNAVAILABLE from None
    # auth has just accepted the provider.
    return await read_connection(session, conn, needs_secret=False)


@router.patch(
    "",
    status_code=204,
    dependencies=[Depends(require_org_owner), Depends(require_dashboard_origin)],
)
async def api_patch_sso(
    org_id: str,
    body: SsoConnectionPatch,
    membership: tuple[User, OrganizationMember] = Depends(require_org_owner),
    session: AsyncSession = Depends(get_session),
) -> Response:
    """Require SSO on the verified domains, and name the owner exempt from it.

    Never calls auth: with auth down, the
    break-glass owner must still be able to turn enforcement off.
    """
    user, _ = membership
    conn = await find_connection(session, org_id)
    if conn is None:
        raise _NO_CONNECTION
    try:
        await set_enforcement(session, conn, body, user.id)
    except BreakGlassRequired:
        raise HTTPException(
            status_code=422, detail={"code": "sso_break_glass_required"}
        ) from None
    except BreakGlassNotOwner:
        raise HTTPException(
            status_code=422, detail={"code": "sso_break_glass_not_owner"}
        ) from None
    return Response(status_code=204)


@router.delete(
    "",
    status_code=204,
    dependencies=[Depends(require_org_owner), Depends(require_dashboard_origin)],
)
async def api_delete_sso(
    org_id: str,
    _: tuple[User, OrganizationMember] = Depends(require_org_owner),
    session: AsyncSession = Depends(get_session),
    auth: AuthClient = Depends(get_auth_client),
) -> Response:
    conn = await find_connection(session, org_id)
    if conn is None:
        raise _NO_CONNECTION
    try:
        await delete_connection(session, conn, auth)
    except AuthUnavailable:
        raise _AUTH_UNAVAILABLE from None
    return Response(status_code=204)


@router.post(
    "/domains/{domain}/verify",
    dependencies=[Depends(require_org_owner), Depends(require_dashboard_origin)],
)
async def api_verify_sso_domain(
    org_id: str,
    domain: str,
    membership: tuple[User, OrganizationMember] = Depends(require_org_owner),
    session: AsyncSession = Depends(get_session),
) -> SsoDomainVerified:
    user, _ = membership
    conn = await find_connection(session, org_id)
    if conn is None:
        raise _NO_CONNECTION
    try:
        verified_at = await verify_domain(session, conn, domain, user.id)
    except DomainNotClaimed:
        raise HTTPException(
            status_code=404, detail={"code": "sso_domain_not_claimed"}
        ) from None
    except TxtNotFound:
        raise HTTPException(
            status_code=409, detail={"code": "sso_txt_not_found"}
        ) from None
    except DomainTaken as exc:
        raise _domain_taken(exc) from None
    return SsoDomainVerified(verified_at=verified_at)


@sign_in_router.get("/discover")
async def api_sso_discover(
    email: str | None = None,
    provider_id: str | None = None,
    session: AsyncSession = Depends(get_session),
) -> SsoDiscovered:
    """The provider to sign in with, by ``email`` or by ``provider_id``.

    Only a verified domain counts, for both: any user can register a
    connection to their own IdP, and a ``/sso/start/<provider_id>`` link must
    not redirect to it unless they proved a domain. Neither parameter, or
    both, is a 422, never a 404: the dashboard reads a 404 on the bare route
    as "SSO is off".
    """
    if (email is None) == (provider_id is None):
        raise HTTPException(status_code=422, detail="give email or provider_id")
    if email is not None:
        domain = email_domain(email)
        conn = None if domain is None else await route(session, domain)
        provider_id = None if conn is None else conn.provider_id
    elif not await has_verified_domain(session, provider_id):
        provider_id = None
    if provider_id is None:
        raise HTTPException(status_code=404, detail="Not Found")
    return SsoDiscovered(provider_id=provider_id)


@sign_in_router.post(
    "/exchange", status_code=204, dependencies=[Depends(require_dashboard_origin)]
)
async def api_sso_exchange(
    body: SsoExchange,
    session: AsyncSession = Depends(get_session),
    jwks: JwksCache = Depends(get_jwks),
) -> Response:
    """The hand-off token for a Hexgate session cookie."""
    try:
        user = await exchange(session, jwks, body.token)
    except ExchangeRefused as exc:
        raise HTTPException(status_code=400, detail={"code": exc.code}) from None
    token = await get_sso_jwt_strategy().write_token(user)
    return await sso_cookie_transport().get_login_response(token)
