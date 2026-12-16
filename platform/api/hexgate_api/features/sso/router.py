"""An org owner's routes for the org's SSO connection.

Every route answers 404 until ``HEXGATE_SSO_ENABLED`` is set, before any
other check. Cookie sessions only: ``require_user`` refuses OAuth tokens on
these unmarked routes.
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
from hexgate_api.features.oauth.client_metadata import (
    NotPublicError,
    PublicFetchError,
)
from hexgate_api.features.sso.auth_client import (
    AuthClient,
    AuthUnavailable,
    get_auth_client,
)
from hexgate_api.features.sso.service import (
    SecretRequired,
    delete_connection,
    find_connection,
    put_connection,
    read_connection,
)
from hexgate_api.models import OrganizationMember, User
from hexgate_api.schemas import SsoConnectionPut, SsoConnectionRead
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

_NO_CONNECTION = HTTPException(status_code=404, detail={"code": "sso_not_configured"})
_AUTH_UNAVAILABLE = HTTPException(
    status_code=503, detail={"code": "sso_auth_unavailable"}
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
    return read_connection(conn, needs_secret=not exists)


@router.put(
    "",
    # The owner check first, so who is calling is decided before the Origin.
    dependencies=[Depends(require_org_owner), Depends(require_dashboard_origin)],
)
async def api_put_sso(
    org_id: str,
    body: SsoConnectionPut,
    membership: tuple[User, OrganizationMember] = Depends(require_org_owner),
    session: AsyncSession = Depends(get_session),
    auth: AuthClient = Depends(get_auth_client),
) -> SsoConnectionRead:
    user, _ = membership
    try:
        conn = await put_connection(session, org_id, body, user.id, auth)
    except SecretRequired:
        raise HTTPException(
            status_code=422, detail={"code": "sso_secret_required"}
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
    except AuthUnavailable:
        raise _AUTH_UNAVAILABLE from None
    # auth has just accepted the provider.
    return read_connection(conn, needs_secret=False)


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
