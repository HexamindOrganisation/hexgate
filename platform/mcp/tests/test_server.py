import json
import os
from pathlib import Path

import httpx
import respx
from starlette.testclient import TestClient

from hexgate_mcp.scopes import OAUTH_SCOPES
from tests.conftest import (
    JWKS_URL,
    RESOURCE,
    SETTINGS,
    jwks,
    mcp_client,
    post_mcp,
    rpc,
)

METADATA_URL = "https://app.hexgate.test/.well-known/oauth-protected-resource/mcp"
INITIALIZE = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "test", "version": "0"},
    },
}


def initialize(c: TestClient, token: str | None = None) -> httpx.Response:
    return post_mcp(c, INITIALIZE, token)


@respx.mock
def test_when_no_token_then_401_names_resource_metadata():
    with mcp_client() as c:
        response = initialize(c)

    assert response.status_code == 401
    assert f'resource_metadata="{METADATA_URL}"' in response.headers["www-authenticate"]


@respx.mock
def test_when_token_is_refused_then_401(key):
    respx.get(JWKS_URL).respond(json=jwks(key))
    token = key.mint(aud="https://other.example/mcp")

    with mcp_client() as c:
        response = initialize(c, token)

    assert response.status_code == 401


@respx.mock
def test_when_token_is_valid_then_initialize_succeeds(key):
    respx.get(JWKS_URL).respond(json=jwks(key))

    with mcp_client() as c:
        response = initialize(c, key.mint())

    assert response.status_code == 200
    assert '"serverInfo"' in response.text


@respx.mock
def test_when_get_on_mcp_then_405_rather_than_an_idle_stream(key):
    respx.get(JWKS_URL).respond(json=jwks(key))

    with mcp_client() as c:
        response = c.get(
            "/mcp",
            headers={
                "Accept": "text/event-stream",
                "Authorization": f"Bearer {key.mint()}",
            },
        )

    assert response.status_code == 405
    assert response.headers["allow"] == "POST"


def test_when_get_on_mcp_has_no_token_then_401_names_resource_metadata():
    with mcp_client() as c:
        response = c.get("/mcp", headers={"Accept": "text/event-stream"})

    assert response.status_code == 401
    assert f'resource_metadata="{METADATA_URL}"' in response.headers["www-authenticate"]


def test_protected_resource_metadata_happy_path():
    with mcp_client() as c:
        response = c.get("/.well-known/oauth-protected-resource/mcp")

    assert response.status_code == 200
    assert response.json()["resource"] == RESOURCE
    assert response.json()["authorization_servers"] == [SETTINGS.issuer]
    assert set(response.json()["scopes_supported"]) == OAUTH_SCOPES
    # /mcp is listed twice on purpose: the GET refusal, then the SDK's route.
    paths = [getattr(r, "path", None) for r in c.app.router.routes]
    assert sorted(paths) == sorted([*set(paths), "/mcp"])


def test_health_happy_path():
    with mcp_client() as c:
        response = c.get("/health")

    assert response.json() == {"status": "ok", "service": "hexgate-mcp"}


@respx.mock
def test_when_tools_are_listed_then_only_the_policy_writers_write(key):
    # Clients may call a read-only tool without asking the user first;
    # policy_save and policy_apply are the writes, and say so.
    respx.get(JWKS_URL).respond(json=jwks(key))

    tools = rpc(key.mint(), "tools/list", {})["tools"]

    read_only = {"readOnlyHint": True, "openWorldHint": False}
    assert {t["name"]: t["annotations"] for t in tools} == {
        "projects_list": read_only,
        "policy_reference": read_only,
        "policy_list_files": read_only,
        "policy_read_file": read_only,
        "policy_resolve": read_only,
        "policy_graph": read_only,
        "policy_risk_facts": read_only,
        "policy_list_roles": read_only,
        "policy_coverage": read_only,
        "policy_search_similar": read_only,
        "policy_check": read_only,
        "policy_dry_run": read_only,
        "policy_diff": read_only,
        "audit_decisions": read_only,
        "context_attributes_seen": read_only,
        "agents_list": read_only,
        "policy_save": {
            "destructiveHint": True,
            "idempotentHint": True,
            "openWorldHint": False,
        },
        "policy_apply": {
            "destructiveHint": True,
            "idempotentHint": False,
            "openWorldHint": False,
        },
    }


# The assistant's copy of the tools it offers its model (platform/assistant
# never imports this package).
ASSISTANT_TOOLS = (
    Path(__file__).resolve().parents[2] / "assistant" / "tests" / "mcp_tools.json"
)


@respx.mock
def test_when_tools_are_listed_then_the_assistant_copy_matches(key):
    """Names and argument schemas only: descriptions reach the assistant live.

    On a deliberate change, regenerate the copy from platform/mcp with
    HEXGATE_UPDATE_ASSISTANT_TOOLS=1 uv run pytest tests/test_server.py
    It rewrites the tools already in the copy: a tool added to the
    assistant's ALLOWLIST needs its entry (its name is enough) first.
    """
    respx.get(JWKS_URL).respond(json=jwks(key))
    copy = json.loads(ASSISTANT_TOOLS.read_text(encoding="utf-8"))

    tools = rpc(key.mint(), "tools/list", {})["tools"]

    pinned = {t["name"]: t.get("inputSchema") for t in copy}
    if os.environ.get("HEXGATE_UPDATE_ASSISTANT_TOOLS"):
        keep = ("name", "description", "inputSchema")
        fresh = [{k: t[k] for k in keep} for t in tools if t["name"] in pinned]
        fresh.sort(key=lambda t: t["name"])
        ASSISTANT_TOOLS.write_text(
            json.dumps(fresh, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        return
    live = {t["name"]: t["inputSchema"] for t in tools}
    assert {name: live.get(name) for name in pinned} == pinned, (
        f"{ASSISTANT_TOOLS} is stale: regenerate it (see this test's docstring)"
    )
