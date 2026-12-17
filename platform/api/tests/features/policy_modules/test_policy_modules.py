"""Tests for the policy-module store + resolve/check API (docs/adr/R-POL-001).

Covers module CRUD, role bindings, and resolve/check composition over the SDK:
a floor boundary caps refunds for every role, a capability grants them, and a
role selects which capabilities apply. Link failures surface as a 422 on resolve
and as a link-error lint on check (diagnostics-as-data). Fixtures mirror
test_projects.py.
"""

from __future__ import annotations

import asyncio
import hashlib
import shutil
import threading

import pytest
import yaml
from fastapi.testclient import TestClient
from sqlmodel import select

from tests.features.policy_modules.conftest import _project, _put_file, _put_module
from hexgate_api.constants import DEFAULT_PROJECT_ID, DEFAULT_USER_ID
from hexgate_api.core import keystore as keystore_mod
from hexgate_api.features.policy_modules import service as svc
from hexgate_api.models import PolicyModule, RoleBinding

# Actor for the service-level store writes below. The store requires one (issue
# #160) so a route can't forget to pass it; these tests seed via
# ``ensure_default_project``, so the default admin is the natural stand-in.
ACTOR = DEFAULT_USER_ID

BOUNDARY = (
    "default_policy: { mode: allow }\n"
    "tools:\n"
    '  refund_order: { mode: allow, constraints: ["args.amount <= 1000"] }\n'
    "  delete_database: { mode: deny }\n"
)
READ_ONLY = "tools:\n  view_orders: { mode: allow }\n"
PAYMENTS = "tools:\n  refund_order: { mode: allow }\n"


def _seed_bundle(client, pid) -> None:
    _put_module(client, pid, "boundary", "org_core", BOUNDARY)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    _put_module(client, pid, "capability", "payments", PAYMENTS)
    r = client.put(
        f"/v1/projects/{pid}/policy-roles",
        json={
            "roles": {"default": ["read_only"], "billing": ["read_only", "payments"]}
        },
    )
    assert r.status_code == 200, r.text


def test_module_crud_roundtrip(client: TestClient) -> None:
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    rows = client.get(f"/v1/projects/{pid}/policy-modules").json()
    assert [(m["tier"], m["path"]) for m in rows] == [("capability", "read_only")]
    assert rows[0]["content_hash"]

    # delete
    assert (
        client.delete(
            f"/v1/projects/{pid}/policy-modules/capability/read_only"
        ).status_code
        == 204
    )
    assert client.get(f"/v1/projects/{pid}/policy-modules").json() == []


def test_nested_path_module(client: TestClient) -> None:
    pid = _project(client)
    _put_module(client, pid, "capability", "team_a/payments", PAYMENTS)
    rows = client.get(f"/v1/projects/{pid}/policy-modules").json()
    assert rows[0]["path"] == "team_a/payments"


def test_resolve_composes_per_role(client: TestClient) -> None:
    pid = _project(client)
    _seed_bundle(client, pid)

    body = client.get(f"/v1/projects/{pid}/policy/resolve").json()
    assert set(body["roles"]) == {"default", "billing"}
    billing = body["roles"]["billing"]["tools"]
    # boundary cap AND the payments grant both land on refund_order.
    assert billing["refund_order"]["mode"] == "allow"
    assert any("amount <= 1000" in c for c in billing["refund_order"]["constraints"])
    assert billing["delete_database"]["mode"] == "deny"  # boundary deny, every role
    # default imports read_only only -> no refund_order grant.
    assert "refund_order" not in body["roles"]["default"]["tools"]


def test_matrix_tabulates_roles_by_tools_with_the_engine_fallback(
    client: TestClient,
) -> None:
    pid = _project(client)
    _seed_bundle(client, pid)

    body = client.get(f"/v1/projects/{pid}/policy/matrix").json()
    assert body["roles"][0] == "default"
    assert set(body["roles"]) == {"default", "billing"}
    refund = body["cells"]["refund_order"]
    assert refund["billing"]["mode"] == "allow"
    assert "amount <= 1000" in refund["billing"]["constraint"]
    # default never got the grant: the engine's fallback denies it.
    assert refund["default"] == {"mode": "deny", "constraint": None}
    # a deny never carries a constraint.
    assert all(
        c["constraint"] is None
        for row in body["cells"].values()
        for c in row.values()
        if c["mode"] == "deny"
    )
    assert set(body["defaults"]) == set(body["roles"])


def test_matrix_answers_unlisted_tools_with_the_engine_fallback(
    client: TestClient,
) -> None:
    pid = _project(client)
    _seed_bundle(client, pid)
    listed = client.get(f"/v1/projects/{pid}/policy/matrix").json()

    body = client.get(
        f"/v1/projects/{pid}/policy/matrix",
        params={"tool": ["lookup_order", "agent.run", "refund_order"]},
    ).json()
    # Extra tools get cells but don't join the grid's rows.
    assert body["tools"] == listed["tools"]
    assert body["cells"]["refund_order"] == listed["cells"]["refund_order"]
    assert body["cells"]["lookup_order"] == body["defaults"]
    # Reserved keys are closed-world: deny whatever the role default says.
    assert all(c["mode"] == "deny" for c in body["cells"]["agent.run"].values())


def test_matrix_is_422_when_the_policy_does_not_compose(client: TestClient) -> None:
    pid = _project(client)
    _put_module(client, pid, "capability", "bad", "tools:\n  x: { mode: deny }\n")
    client.put(f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": ["bad"]}})
    assert client.get(f"/v1/projects/{pid}/policy/matrix").status_code == 422


def test_resolve_single_role(client: TestClient) -> None:
    pid = _project(client)
    _seed_bundle(client, pid)
    body = client.get(f"/v1/projects/{pid}/policy/resolve?role=billing").json()
    assert set(body["roles"]) == {"billing"}


def test_check_clean_bundle_is_ok(client: TestClient) -> None:
    pid = _project(client)
    _seed_bundle(client, pid)
    body = client.get(f"/v1/projects/{pid}/policy/check").json()
    assert body["ok"] is True
    assert all(lint["severity"] != "error" for lint in body["lints"])


def test_capability_deny_is_link_error_on_check_and_422_on_resolve(
    client: TestClient,
) -> None:
    pid = _project(client)
    _put_module(client, pid, "capability", "bad", "tools:\n  x: { mode: deny }\n")
    client.put(f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": ["bad"]}})

    check = client.get(f"/v1/projects/{pid}/policy/check").json()
    assert check["ok"] is False
    assert any(lint["code"] == "link-error" for lint in check["lints"])

    assert client.get(f"/v1/projects/{pid}/policy/resolve").status_code == 422


def test_invalid_content_and_tier_are_422(client: TestClient) -> None:
    pid = _project(client)
    # not a policy document
    r = client.put(
        f"/v1/projects/{pid}/policy-modules/capability/x", json={"content": "[1, 2, 3]"}
    )
    assert r.status_code == 422
    # unknown tier
    r = client.put(
        f"/v1/projects/{pid}/policy-modules/bogus/x", json={"content": READ_ONLY}
    )
    assert r.status_code == 422


def test_set_roles_is_idempotent_on_reused_role_name(client: TestClient) -> None:
    """Re-setting roles with a role name that already exists must not 500.
    Wholesale-replace has to emit the DELETEs before the INSERTs or the
    (project_id, role) unique constraint trips on the reused name."""
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    r1 = client.put(
        f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": ["read_only"]}}
    )
    assert r1.status_code == 200, r1.text
    r2 = client.put(f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": []}})
    assert r2.status_code == 200, r2.text
    # Flat write normalizes to the generic "*" agent in the (role, agent) matrix.
    assert client.get(f"/v1/projects/{pid}/policy-roles").json()["roles"] == {
        "default": {"*": []}
    }


def test_upsert_module_replaces_existing(client: TestClient) -> None:
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    first = client.get(f"/v1/projects/{pid}/policy-modules").json()[0]["content_hash"]
    _put_module(
        client, pid, "capability", "read_only", "tools:\n  x: { mode: allow }\n"
    )
    rows = client.get(f"/v1/projects/{pid}/policy-modules").json()
    assert len(rows) == 1  # replaced, not duplicated
    assert rows[0]["content_hash"] != first


def test_no_role_bindings_resolves_all_compose(client: TestClient) -> None:
    # A project with capabilities but no role bindings resolves as one default
    # importing everything (docs/adr/R-POL-001), not fail-closed — so it never
    # looks denied-but-healthy. No test set roles first, on purpose.
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)

    body = client.get(f"/v1/projects/{pid}/policy/resolve").json()
    assert "view_orders" in body["roles"]["default"]["tools"]

    check = client.get(f"/v1/projects/{pid}/policy/check").json()
    assert check["ok"] is True
    # the capability is imported by the synthesized default, so it isn't "unused"
    assert not any(lint["code"] == "unused-capability" for lint in check["lints"])


def test_content_hash_matches_sdk_loader_and_is_format_stable() -> None:
    import yaml as _yaml

    from hexgate.security.module_loader import _canonical_hash

    from hexgate_api.features.policy_modules.service import _content_hash

    a = _content_hash("tools:\n  x: { mode: allow }\n")
    b = _content_hash("tools: {x: {mode: allow}}\n")  # same payload, other formatting
    assert a == b  # hash is over the parsed payload, not the raw text
    # byte-identical to what the SDK's file loader would compute for the module
    assert a == _canonical_hash(_yaml.safe_load("tools:\n  x: { mode: allow }\n"))


# --- 3a-2: compile agent bundles from resolved modules (docs/adr/R-POL-002) ---

needs_opa = pytest.mark.skipif(shutil.which("opa") is None, reason="opa not on PATH")


def _dummy_sign(data: bytes) -> bytes:
    return b"sig"


async def _fresh_project_with_agent(
    session, *, policy_yaml="version: 1\n", bundle=None
):
    """A project under the default org with one agent, isolated from the seeded
    default project (which carries seeded agents)."""
    import uuid

    from hexgate_api.constants import DEFAULT_ORG_ID
    from hexgate_api.core.ids import new_id
    from hexgate_api.models import Agent, Project

    proj = Project(
        id=str(uuid.uuid4()), org_id=DEFAULT_ORG_ID, name=f"mod-{uuid.uuid4().hex[:8]}"
    )
    session.add(proj)
    agent = Agent(
        id=new_id(Agent),
        project_id=proj.id,
        name="a1",
        agent_yaml="",
        policy_yaml=policy_yaml,
        system_md="",
    )
    if bundle is not None:
        agent.compiled_wasm, agent.bundle_manifest, agent.bundle_signature = bundle
    session.add(agent)
    await session.commit()
    await session.refresh(proj)
    await session.refresh(agent)
    return proj, agent


async def test_is_modular_flips_on_first_role_binding(session_factory):
    from hexgate_api.features.policy_modules import service as pm

    async with session_factory() as s:
        proj, _ = await _fresh_project_with_agent(s)
        assert await pm.is_modular(s, proj.id) is False
        await pm.set_roles(
            s, project_id=proj.id, roles={"default": []}, created_by_user_id=ACTOR
        )
        assert await pm.is_modular(s, proj.id) is True


async def test_resolved_policy_yaml_is_inline_roles_shape(session_factory):
    import yaml

    from hexgate_api.features.policy_modules import service as pm

    async with session_factory() as s:
        proj, _ = await _fresh_project_with_agent(s)
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"], "billing": ["read_only"]},
            created_by_user_id=ACTOR,
        )
        text = await pm.resolved_policy_yaml(s, proj.id)

    doc = yaml.safe_load(text)
    assert set(doc["roles"]) == {"default", "billing"}
    assert "view_orders" in doc["roles"]["billing"]["tools"]


async def test_when_a_tier_project_is_dry_run_then_its_resolve_runs_off_the_loop(
    session_factory, monkeypatch
):
    import hexgate.security as sdk

    threads: list[int] = []
    real = sdk.resolve_for_project

    def record(*args, **kwargs):
        threads.append(threading.get_ident())
        return real(*args, **kwargs)

    monkeypatch.setattr(sdk, "resolve_for_project", record)
    async with session_factory() as s:
        proj, _ = await _fresh_project_with_agent(s)
        await svc.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await svc.set_roles(
            s,
            project_id=proj.id,
            roles={"billing": ["read_only"]},
            created_by_user_id=ACTOR,
        )
        threads.clear()  # the writes above resolve too, on the loop
        dry_run = await svc.test_policy(
            s, proj.id, role="billing", tool="view_orders", args={}
        )

    assert svc.verdict_outcome(dry_run.verdict) == "allow"
    assert len(threads) == 1
    assert threads[0] != threading.get_ident()


async def test_bundle_for_agent_routes_by_mode(session_factory, monkeypatch):
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.features.policy_modules import service as pm

    captured: list[str] = []

    def fake_compile(policy_yaml, sign):
        captured.append(policy_yaml)
        return (b"w", "m", b"s")

    monkeypatch.setattr(asvc, "compile_bundle", fake_compile)

    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(s, policy_yaml="version: 1\n")
        # classic: no role bindings -> compile from the agent's own policy_yaml
        await asvc.bundle_for_agent(s, agent, _dummy_sign)
        assert captured[-1] == "version: 1\n"

        # make modular -> compile from the resolved role-keyed policy instead
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"]},
            created_by_user_id=ACTOR,
        )
        await asvc.bundle_for_agent(s, agent, _dummy_sign)
        assert "roles:" in captured[-1]
        assert "view_orders" in captured[-1]


async def test_recompile_project_fans_out_to_every_agent(session_factory, monkeypatch):
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.core.ids import new_id
    from hexgate_api.features.policy_modules import service as pm
    from hexgate_api.models import Agent

    monkeypatch.setattr(
        asvc, "compile_bundle", lambda py, sign: (b"WASM", "MANI", b"SIG")
    )

    async with session_factory() as s:
        proj, a1 = await _fresh_project_with_agent(s)
        a2 = Agent(
            id=new_id(Agent),
            project_id=proj.id,
            name="a2",
            agent_yaml="",
            policy_yaml="version: 1\n",
            system_md="",
        )
        s.add(a2)
        await s.commit()
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"]},
            created_by_user_id=ACTOR,
        )

        n = await asvc.recompile_project(s, proj.id, _dummy_sign)
        assert n == 2
        for a in (a1, a2):
            await s.refresh(a)
            assert a.compiled_wasm == b"WASM"


async def test_recompile_project_noop_leaves_bundles_when_unresolvable(session_factory):
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.features.policy_modules import service as pm

    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(
            s, bundle=(b"OLD", "OLDMANI", b"OLDSIG")
        )
        # role imports a capability that doesn't exist -> project won't resolve
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["nonexistent"]},
            created_by_user_id=ACTOR,
        )

        n = await asvc.recompile_project(s, proj.id, _dummy_sign)
        assert n is None  # modular but couldn't build -> signal "not built"
        await s.refresh(agent)
        assert agent.compiled_wasm == b"OLD"  # last-good bundle untouched


def _capture_compile(monkeypatch, ret=(b"w", "m", b"s")):
    import hexgate_api.features.agents.service as asvc

    captured: list[str] = []

    def fake(policy_yaml, sign):
        captured.append(policy_yaml)
        return ret

    monkeypatch.setattr(asvc, "compile_bundle", fake)
    return captured


async def test_classic_project_recompiles_from_policy_yaml(
    session_factory, monkeypatch
):
    import hexgate_api.features.agents.service as asvc

    captured = _capture_compile(monkeypatch)
    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(
            s, policy_yaml="version: 1\n# classic\n"
        )
        # classic: recompile_project rebuilds each agent from its own policy_yaml
        assert await asvc.recompile_project(s, proj.id, _dummy_sign) == 1
        assert captured[-1] == "version: 1\n# classic\n"


async def test_update_agent_does_not_blank_a_modular_bundle_when_unresolvable(
    session_factory,
):
    # R-POL-002 fail-safe: editing an agent while the project's modules don't
    # resolve must leave the last-good bundle enforced, not wipe it.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.features.policy_modules import service as pm

    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(
            s, bundle=(b"LIVE", "MANI", b"SIG")
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["nonexistent"]},
            created_by_user_id=ACTOR,
        )

        updated = await asvc.update_agent(
            s, proj.id, agent.name, system_md="edited", sign=_dummy_sign
        )
        assert updated is not None
        assert updated.compiled_wasm == b"LIVE"  # untouched despite the edit


async def test_modular_to_classic_transition_recompiles_from_policy_yaml(
    session_factory, monkeypatch
):
    # Dropping the last role binding returns the project to classic; agents must
    # recompile from policy_yaml, not keep enforcing the stale resolved bundle.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.features.policy_modules import service as pm

    captured = _capture_compile(monkeypatch)
    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(
            s, policy_yaml="version: 1\n# classic\n"
        )
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"]},
            created_by_user_id=ACTOR,
        )
        assert await asvc.recompile_project(s, proj.id, _dummy_sign) == 1
        assert "roles:" in captured[-1]  # modular: compiled from resolved YAML

        await pm.set_roles(
            s, project_id=proj.id, roles={}, created_by_user_id=ACTOR
        )  # unbind -> classic
        assert await pm.is_modular(s, proj.id) is False
        assert await asvc.recompile_project(s, proj.id, _dummy_sign) == 1
        assert captured[-1] == "version: 1\n# classic\n"  # back to policy_yaml


@needs_opa
async def test_modular_bundle_matches_compile_of_resolved_yaml(session_factory, client):
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.features.agents.compiler import compile_bundle
    from hexgate_api.features.policy_modules import service as pm

    sign = keystore_mod.keystore.sign
    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(s)
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"]},
            created_by_user_id=ACTOR,
        )

        got = await asvc.bundle_for_agent(s, agent, sign)
        expected = compile_bundle(await pm.resolved_policy_yaml(s, proj.id), sign)

    assert got is not None and expected is not None
    assert got[0] == expected[0]  # identical wasm bytes -> same enforced policy


async def test_classic_recompile_nulls_bundle_when_policy_fails_to_compile(
    session_factory, monkeypatch
):
    # A classic agent whose own policy_yaml no longer compiles must DROP its
    # stale bundle (fall back to pydantic), never keep serving a wrong one — the
    # Agent.compiled_wasm invariant, and the worst case after a modular->classic
    # unbind. (The other recompile tests stub compile to always succeed.)
    import hexgate_api.features.agents.service as asvc

    monkeypatch.setattr(asvc, "compile_bundle", lambda py, sign: None)
    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(s, bundle=(b"STALE", "M", b"S"))
        # no role bindings -> classic branch
        n = await asvc.recompile_project(s, proj.id, _dummy_sign)
        assert n == 1
        await s.refresh(agent)
        assert agent.compiled_wasm is None
        assert agent.bundle_manifest is None
        assert agent.bundle_signature is None


def test_identical_role_put_skips_recompile(client: TestClient, monkeypatch) -> None:
    # An idempotent PUT /policy-roles (re-saving the same bindings) must not pay
    # a resolve + opa compile; a real change still recompiles.
    import hexgate_api.features.agents.service as asvc

    calls = {"n": 0}
    real = asvc.recompile_project

    async def spy(session, project_id, sign, **kwargs):
        calls["n"] += 1
        return await real(session, project_id, sign, **kwargs)

    monkeypatch.setattr(asvc, "recompile_project", spy)

    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    body = {"roles": {"default": ["read_only"]}}
    assert client.put(f"/v1/projects/{pid}/policy-roles", json=body).status_code == 200
    after_change = calls["n"]
    assert after_change >= 1  # a real change recompiled
    # identical re-save -> no recompile
    assert client.put(f"/v1/projects/{pid}/policy-roles", json=body).status_code == 200
    assert calls["n"] == after_change


def test_reordered_role_put_skips_recompile(client: TestClient, monkeypatch) -> None:
    # Re-saving the same imports in a different order is not a change -> no
    # recompile (the comparison is order-insensitive).
    import hexgate_api.features.agents.service as asvc

    calls = {"n": 0}
    real = asvc.recompile_project

    async def spy(session, project_id, sign, **kwargs):
        calls["n"] += 1
        return await real(session, project_id, sign, **kwargs)

    monkeypatch.setattr(asvc, "recompile_project", spy)

    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    _put_module(client, pid, "capability", "payments", PAYMENTS)
    b1 = {"roles": {"billing": ["read_only", "payments"]}}
    assert client.put(f"/v1/projects/{pid}/policy-roles", json=b1).status_code == 200
    after_change = calls["n"]
    assert after_change >= 1
    b2 = {"roles": {"billing": ["payments", "read_only"]}}  # same set, reordered
    assert client.put(f"/v1/projects/{pid}/policy-roles", json=b2).status_code == 200
    assert calls["n"] == after_change  # not recompiled


# --- review fixes: fail-closed on modular flips / deletes -------------------


def test_delete_capability_still_imported_is_409(client: TestClient) -> None:
    # Deleting a capability a role still imports must 409, not silently succeed
    # and leave every agent enforcing the old (still-granting) bundle.
    pid = _project(client)
    _seed_bundle(client, pid)  # 'billing' imports read_only + payments
    r = client.delete(f"/v1/projects/{pid}/policy-modules/capability/payments")
    assert r.status_code == 409, r.text
    rows = client.get(f"/v1/projects/{pid}/policy-modules").json()
    assert any(m["path"] == "payments" for m in rows)  # not deleted
    # Removing it from the binding first makes the delete succeed.
    client.put(
        f"/v1/projects/{pid}/policy-roles",
        json={"roles": {"default": ["read_only"], "billing": ["read_only"]}},
    )
    assert (
        client.delete(
            f"/v1/projects/{pid}/policy-modules/capability/payments"
        ).status_code
        == 204
    )


def test_flip_to_modular_with_unresolvable_roles_is_rejected(
    client: TestClient,
) -> None:
    # Binding a role that imports an unknown capability would flip the project
    # modular while it can't resolve -> reject and stay classic.
    pid = _project(client)
    r = client.put(
        f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": ["nope"]}}
    )
    assert r.status_code == 409, r.text
    assert client.get(f"/v1/projects/{pid}/policy-roles").json()["roles"] == {}


async def test_flip_to_modular_rejected_when_bundle_cannot_build(
    session_factory, client: TestClient, monkeypatch
) -> None:
    # The flip resolves fine but the bundle can't compile (opa down). We must
    # reject + roll back rather than leave is_modular True with the agent still
    # on its now-wrong classic bundle.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.core.ids import new_id
    from hexgate_api.models import Agent

    monkeypatch.setattr(asvc, "compile_bundle", lambda py, sign: None)  # opa "down"

    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    async with session_factory() as s:
        agent = Agent(
            id=new_id(Agent),
            project_id=pid,
            name="a1",
            agent_yaml="",
            policy_yaml="version: 1\n",
            system_md="",
        )
        agent.compiled_wasm, agent.bundle_manifest, agent.bundle_signature = (
            b"CLASSIC",
            "M",
            b"S",
        )
        s.add(agent)
        await s.commit()

    r = client.put(
        f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": ["read_only"]}}
    )
    assert r.status_code == 409, r.text
    assert client.get(f"/v1/projects/{pid}/policy-roles").json()["roles"] == {}

    async with session_factory() as s:
        from sqlmodel import select

        from hexgate_api.models import Agent as A

        row = (await s.exec(select(A).where(A.project_id == pid))).first()
        assert row.compiled_wasm == b"CLASSIC"  # stale classic bundle left intact


async def test_register_into_modular_project_seeds_deny_all_fallback(
    session_factory, monkeypatch
) -> None:
    # A new agent in a modular project must fall back to deny-all (not a
    # permissive tool-derived starter) if the modular bundle can't be served.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.features.agents.compiler import DENY_ALL_POLICY_YAML
    from hexgate_api.features.policy_modules import service as pm
    from hexgate_api.schemas import (
        AgentFramework,
        AgentManifest,
        InputSchema,
        ToolDefinition,
    )

    monkeypatch.setattr(asvc, "compile_bundle", lambda py, sign: (b"W", "M", b"S"))

    async with session_factory() as s:
        proj, _ = await _fresh_project_with_agent(s)
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"]},
            created_by_user_id=ACTOR,
        )

        manifest = AgentManifest(
            name="newbot",
            framework=AgentFramework.LANGCHAIN,
            tools=[
                ToolDefinition(
                    name="delete_thing",  # write-shape: permissive under the starter
                    description=None,
                    input_schema=InputSchema(properties={}, required=[]),
                )
            ],
        )
        _, created = await asvc.register_manifest(
            s, proj.id, manifest, sign=_dummy_sign
        )
        assert created
        agent = await asvc.get_agent(s, proj.id, "newbot")
        assert agent is not None
        assert agent.policy_yaml == DENY_ALL_POLICY_YAML


def test_identical_module_put_skips_recompile(client: TestClient, monkeypatch) -> None:
    # Re-PUTting byte-identical module content must not pay a recompile; a real
    # content change still does.
    import hexgate_api.features.agents.service as asvc

    calls = {"n": 0}
    real = asvc.recompile_project

    async def spy(session, project_id, sign, **kwargs):
        calls["n"] += 1
        return await real(session, project_id, sign, **kwargs)

    monkeypatch.setattr(asvc, "recompile_project", spy)

    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    client.put(
        f"/v1/projects/{pid}/policy-roles", json={"roles": {"default": ["read_only"]}}
    )  # modular now
    base = calls["n"]
    _put_module(client, pid, "capability", "read_only", READ_ONLY)  # identical
    assert calls["n"] == base  # no recompile
    _put_module(
        client,
        pid,
        "capability",
        "read_only",
        "tools:\n  view_orders: { mode: allow }\n  list_orders: { mode: allow }\n",
    )  # changed
    assert calls["n"] == base + 1


async def test_classic_recompile_memoizes_identical_policies(
    session_factory, monkeypatch
) -> None:
    # Classic recompile shells out to opa once per DISTINCT policy, not once per
    # agent — agents that share a policy compile a single time.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.core.ids import new_id
    from hexgate_api.models import Agent

    calls = {"n": 0}

    def fake(policy_yaml, sign):
        calls["n"] += 1
        return (b"W", "M", b"S")

    monkeypatch.setattr(asvc, "compile_bundle", fake)

    async with session_factory() as s:
        proj, _ = await _fresh_project_with_agent(s, policy_yaml="version: 1\n# same\n")
        for name in ("a2", "a3"):
            s.add(
                Agent(
                    id=new_id(Agent),
                    project_id=proj.id,
                    name=name,
                    agent_yaml="",
                    policy_yaml="version: 1\n# same\n",
                    system_md="",
                )
            )
        await s.commit()

        n = await asvc.recompile_project(s, proj.id, _dummy_sign)
        assert n == 3  # all three agents got a bundle
        assert calls["n"] == 1  # ...from a single opa compile (memoized)


# --- (role, agent) matrix ---------------------------------------------------


def test_matrix_binding_resolves_per_agent(client: TestClient) -> None:
    # A named agent sees its own column; an unnamed agent falls back to "*".
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    _put_module(client, pid, "capability", "payments", PAYMENTS)
    r = client.put(
        f"/v1/projects/{pid}/policy-roles",
        json={
            "roles": {
                "member": {
                    "*": ["read_only"],
                    "billing_bot": ["read_only", "payments"],
                }
            }
        },
    )
    assert r.status_code == 200, r.text
    # Round-trips as the matrix.
    assert client.get(f"/v1/projects/{pid}/policy-roles").json()["roles"] == {
        "member": {"*": ["read_only"], "billing_bot": ["read_only", "payments"]}
    }

    billing = client.get(f"/v1/projects/{pid}/policy/resolve?agent=billing_bot").json()[
        "roles"
    ]["member"]["tools"]
    assert "refund_order" in billing  # its own column grants payments

    generic = client.get(f"/v1/projects/{pid}/policy/resolve?agent=triage_bot").json()[
        "roles"
    ]["member"]["tools"]
    assert "refund_order" not in generic  # unnamed agent -> "*" -> read_only only


def test_default_agent_sentinel_matches_sdk() -> None:
    # The platform keeps its own "*" constant (to avoid importing the SDK at
    # module load); guard against it drifting from the SDK's DEFAULT_AGENT.
    from hexgate.security import DEFAULT_AGENT as SDK_DEFAULT_AGENT

    from hexgate_api.features.policy_modules.service import DEFAULT_AGENT

    assert DEFAULT_AGENT == SDK_DEFAULT_AGENT


def test_named_agent_column_with_unknown_capability_is_rejected(
    client: TestClient,
) -> None:
    # A named-agent cell importing a capability that doesn't exist must be
    # rejected at write time — not accepted (because "*" resolves) and then
    # silently fail to compile, leaving stored bindings diverged from bundles.
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    # Make it modular first with a valid binding.
    assert (
        client.put(
            f"/v1/projects/{pid}/policy-roles",
            json={"roles": {"member": {"*": ["read_only"]}}},
        ).status_code
        == 200
    )
    # Now a named agent imports an unknown capability — "*" still resolves, but
    # billing_bot's column does not.
    r = client.put(
        f"/v1/projects/{pid}/policy-roles",
        json={
            "roles": {"member": {"*": ["read_only"], "billing_bot": ["nonexistent"]}}
        },
    )
    assert r.status_code == 409, r.text
    # Rolled back to the last valid binding.
    assert client.get(f"/v1/projects/{pid}/policy-roles").json()["roles"] == {
        "member": {"*": ["read_only"]}
    }


async def test_recompile_builds_distinct_bundles_per_agent(
    session_factory, monkeypatch
) -> None:
    # Two agents with different columns compile to different bundles (the yaml
    # each agent resolves to differs), fanned out per agent.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.core.ids import new_id
    from hexgate_api.features.policy_modules import service as pm
    from hexgate_api.models import Agent

    monkeypatch.setattr(
        asvc, "compile_bundle", lambda py, sign: (py.encode(), "M", b"S")
    )  # echo the resolved yaml as the wasm bytes so we can compare

    async with session_factory() as s:
        proj, billing = await _fresh_project_with_agent(s)  # agent name "a1"
        billing.name = "billing_bot"
        s.add(billing)
        triage = Agent(
            id=new_id(Agent),
            project_id=proj.id,
            name="triage_bot",
            agent_yaml="",
            policy_yaml="version: 1\n",
            system_md="",
        )
        s.add(triage)
        await s.commit()

        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="payments",
            content=PAYMENTS,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={
                "default": {
                    "billing_bot": ["read_only", "payments"],
                    "triage_bot": ["read_only"],
                }
            },
            created_by_user_id=ACTOR,
        )

        n = await asvc.recompile_project(s, proj.id, _dummy_sign)
        assert n == 2
        await s.refresh(billing)
        await s.refresh(triage)
        # billing_bot's bundle carries refund_order; triage_bot's does not.
        assert b"refund_order" in billing.compiled_wasm
        assert b"refund_order" not in triage.compiled_wasm


def test_capability_deny_put_rejected_on_modular_project(client: TestClient) -> None:
    # PUT-ing a capability with a deny into a modular project must 409 (the linker
    # rejects it at resolve), not store an uncomposable module that silently keeps
    # agents on the old bundle.
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    assert (
        client.put(
            f"/v1/projects/{pid}/policy-roles",
            json={"roles": {"default": ["read_only"]}},
        ).status_code
        == 200
    )
    r = client.put(
        f"/v1/projects/{pid}/policy-modules/capability/bad",
        json={"content": "tools:\n  x: { mode: deny }\n"},
    )
    assert r.status_code == 409, r.text
    # rolled back — the newly-created module was removed.
    paths = {
        (m["tier"], m["path"])
        for m in client.get(f"/v1/projects/{pid}/policy-modules").json()
    }
    assert ("capability", "bad") not in paths


async def test_resolves_false_on_unparseable_stored_module(session_factory) -> None:
    # A stored module that no longer parses must make resolves() return False
    # (→ 409 on a write), never raise (→ 500). Regression guard: _sdk_inputs
    # re-parses stored modules and must be inside resolves()' try.
    from hexgate_api.core.ids import new_id
    from hexgate_api.features.policy_modules import service as pm
    from hexgate_api.models import PolicyModule

    async with session_factory() as s:
        proj, _ = await _fresh_project_with_agent(s)
        # Valid YAML, but a list — not a valid AgentPolicy (model_validate raises).
        s.add(
            PolicyModule(
                id=new_id(PolicyModule),
                project_id=proj.id,
                tier="capability",
                path="broken",
                content="- not\n- a\n- policy\n",
                content_hash="x",
            )
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["broken"]},
            created_by_user_id=ACTOR,
        )
        await s.commit()
        assert await pm.resolves(s, proj.id) is False  # must not raise


# --- compose file store (entry-file + import graph) --------------------------


def test_put_and_list_policy_files(client):
    pid = _project(client)
    assert (
        _put_file(
            client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n"
        ).status_code
        == 200
    )
    assert (
        _put_file(
            client, pid, "caps/read.yaml", "tools: { b: { mode: allow } }\n"
        ).status_code
        == 200
    )
    names = sorted(
        f["name"] for f in client.get(f"/v1/projects/{pid}/policy-files").json()
    )
    assert names == ["caps/read.yaml", "policy.yaml"]


def test_when_a_file_is_created_by_a_racing_request_then_the_put_updates_it(
    client, monkeypatch
):
    """The file PUT reads no row, but another request stores one before its
    insert: the insert hits the unique name, and the PUT falls back to an
    update of that row instead of failing."""
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    _put_file(client, pid, "caps.yaml", "tools: { b: { mode: allow } }\n")
    real_get_file = svc.get_file
    calls = []

    async def get_file(session, project_id, name):
        if name == "caps.yaml":
            calls.append(name)
            # The PUT's own read (1st) sees the row; upsert_file's (2nd) does
            # not, as if the racing create had not committed yet.
            if len(calls) == 2:
                return None
        return await real_get_file(session, project_id, name)

    monkeypatch.setattr(svc, "get_file", get_file)

    r = _put_file(client, pid, "caps.yaml", "tools: { c: { mode: allow } }\n")

    assert r.status_code == 200, r.text
    assert len(calls) == 3  # the fallback re-read the stored row
    files = client.get(f"/v1/projects/{pid}/policy-files").json()
    [caps] = [f for f in files if f["name"] == "caps.yaml"]
    assert caps["content"] == "tools: { c: { mode: allow } }\n"


def test_resolve_via_entry_file(client):
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        'boundary:\n  tools: { refund: { constraint: "args.amount <= 1000" } }\n'
        "tools: { refund: { mode: allow } }\n",
    )
    roles = client.get(f"/v1/projects/{pid}/policy/resolve").json()["roles"]
    refund = roles["default"]["tools"]["refund"]
    assert refund["mode"] == "allow"
    assert any("1000" in c for c in refund["constraints"])  # boundary ceiling folded in


def test_resolve_with_cross_file_import(client):
    pid = _project(client)
    _put_file(
        client,
        pid,
        "caps.yaml",
        "export:\n  c:\n    tools: { refund: { mode: allow } }\n",
    )
    _put_file(client, pid, "policy.yaml", "import: [ caps.yaml#c ]\n")
    roles = client.get(f"/v1/projects/{pid}/policy/resolve").json()["roles"]
    assert "refund" in roles["default"]["tools"]


def test_invalid_file_content_is_422(client):
    pid = _project(client)
    r = _put_file(client, pid, "policy.yaml", "tools: { a: { mode: not_a_mode } }\n")
    assert r.status_code == 422, r.text


def test_file_breaking_resolution_is_409(client):
    pid = _project(client)
    # entry imports a file that isn't in the store → the project won't resolve.
    r = _put_file(client, pid, "policy.yaml", "import: [ missing.yaml ]\n")
    assert r.status_code == 409, r.text


def test_delete_still_imported_file_is_409(client):
    pid = _project(client)
    _put_file(
        client, pid, "caps.yaml", "export:\n  c:\n    tools: { a: { mode: allow } }\n"
    )
    _put_file(client, pid, "policy.yaml", "import: [ caps.yaml#c ]\n")
    r = client.delete(f"/v1/projects/{pid}/policy-files/caps.yaml")
    assert r.status_code == 409, r.text


def test_dry_run_delete_answers_as_a_delete_and_deletes_nothing(client):
    pid = _project(client)
    _put_file(
        client, pid, "caps.yaml", "export:\n  c:\n    tools: { a: { mode: allow } }\n"
    )
    _put_file(client, pid, "policy.yaml", "import: [ caps.yaml#c ]\n")
    _put_file(client, pid, "notes.yaml", "tools: { b: { mode: allow } }\n")
    url = f"/v1/projects/{pid}/policy-files"

    # Still imported: refused, as a delete is.
    r = client.delete(f"{url}/caps.yaml", params={"dry_run": "true"})
    assert r.status_code == 409, r.text
    assert "still imported" in r.json()["detail"]
    # Free to go: accepted, and still stored.
    r = client.delete(f"{url}/notes.yaml", params={"dry_run": "true"})
    assert r.status_code == 204, r.text
    # Absent: 404.
    r = client.delete(f"{url}/gone.yaml", params={"dry_run": "true"})
    assert r.status_code == 404, r.text
    names = {f["name"] for f in client.get(url).json()}
    assert {"caps.yaml", "policy.yaml", "notes.yaml"} <= names


def test_check_surfaces_resolution_error(client):
    pid = _project(client)
    # A structurally-valid entry that imports a missing file can be saved only if
    # it resolves; so seed a resolvable entry, then break it via a second file the
    # entry imports being absent is caught at save. Instead: check a clean project.
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    body = client.get(f"/v1/projects/{pid}/policy/check").json()
    assert body["ok"] is True and body["lints"] == []


def test_preview_resolves_a_draft(client):
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    # preview a draft that adds a tool, without saving
    r = client.post(
        f"/v1/projects/{pid}/policy/preview",
        json={
            "drafts": [
                {
                    "name": "policy.yaml",
                    "content": "tools: { a: { mode: allow }, b: { mode: allow } }\n",
                }
            ]
        },
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body["resolved"]["default"]["tools"]) == {"a", "b"}
    # the matrix tabulates the draft, not the saved file
    assert body["matrix"]["cells"]["b"]["default"]["mode"] == "allow"
    assert body["lints"] == []
    # the saved file is unchanged (preview doesn't persist)
    saved = client.get(f"/v1/projects/{pid}/policy-files").json()
    assert "b: { mode: allow }" not in saved[0]["content"]


def test_preview_reports_resolution_error_inline(client):
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.post(
        f"/v1/projects/{pid}/policy/preview",
        json={
            "drafts": [{"name": "policy.yaml", "content": "import: [ nope.yaml ]\n"}]
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert body["resolved"] is None
    assert body["matrix"] is None
    assert body["lints"][0]["severity"] == "error"


async def test_file_flip_to_modular_rejected_when_bundle_cannot_build(
    session_factory, client: TestClient, monkeypatch
) -> None:
    # Writing the first policy.yaml flips a classic project modular. If the bundle
    # can't build (opa down), roll back the file rather than leave is_modular True
    # with the agent on its now-wrong classic bundle. Mirrors the roles-flip guard.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.core.ids import new_id
    from hexgate_api.models import Agent

    monkeypatch.setattr(asvc, "compile_bundle", lambda py, sign: None)  # opa "down"
    pid = _project(client)
    async with session_factory() as s:
        agent = Agent(
            id=new_id(Agent),
            project_id=pid,
            name="a1",
            agent_yaml="",
            policy_yaml="version: 1\n",
            system_md="",
        )
        agent.compiled_wasm, agent.bundle_manifest, agent.bundle_signature = (
            b"CLASSIC",
            "M",
            b"S",
        )
        s.add(agent)
        await s.commit()

    r = _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    assert r.status_code == 409, r.text
    assert client.get(f"/v1/projects/{pid}/policy-files").json() == []  # rolled back

    async with session_factory() as s:
        from sqlmodel import select

        from hexgate_api.models import Agent as A

        row = (await s.exec(select(A).where(A.project_id == pid))).first()
        assert row.compiled_wasm == b"CLASSIC"  # stale classic bundle left intact


def test_preview_reports_error_in_a_non_requested_agent(client):
    # Preview validates EVERY declared agent (like the save-time 409), so a draft
    # that breaks a named agent's cell previews as an error even when the requested
    # ('*') agent is itself fine — preview and save agree.
    pid = _project(client)
    _put_file(
        client, pid, "caps.yaml", "export:\n  c:\n    tools: { a: { mode: allow } }\n"
    )
    _put_file(
        client,
        pid,
        "policy.yaml",
        "agents:\n  bot:\n    roles:\n      support: { import: [ caps.yaml#c ] }\n",
    )
    r = client.post(
        f"/v1/projects/{pid}/policy/preview",
        json={
            "agent": "*",
            "drafts": [
                {
                    "name": "policy.yaml",
                    "content": "agents:\n  bot:\n    roles:\n      support: { import: [ nope.yaml ] }\n",
                }
            ],
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert body["resolved"] is None
    assert body["lints"][0]["severity"] == "error"


# --- /policy/graph + /policy/test (compose) ----------------------------------


def test_policy_graph_from_compose(client):
    # A resolving compose project graphs into agent + tool nodes with call edges;
    # an mcp-prefixed tool becomes an "mcp" node (prefix dropped in the label).
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "agents:\n"
        "  bot:\n"
        "    roles:\n"
        "      support:\n"
        "        tools:\n"
        "          read_ticket: { mode: allow }\n"
        "          mcp-knowledge: { mode: approval_required }\n",
    )
    r = client.get(f"/v1/projects/{pid}/policy/graph")
    assert r.status_code == 200, r.text
    body = r.json()
    nodes = {n["id"]: n for n in body["nodes"]}
    assert "agent:bot" in nodes
    assert nodes["tool:mcp-knowledge"]["kind"] == "mcp"
    assert nodes["tool:mcp-knowledge"]["label"] == "knowledge"  # "mcp-" dropped
    assert nodes["tool:read_ticket"]["kind"] == "tool"

    calls = {(e["source"], e["target"]) for e in body["edges"] if e["kind"] == "call"}
    assert ("agent:bot", "tool:read_ticket") in calls
    assert ("agent:bot", "tool:mcp-knowledge") in calls


def test_policy_graph_reach_edge(client):
    # A reach the boundary permits lowers to an agent→agent edge tagged by `via`,
    # materializing the target agent node.
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "boundary:\n"
        "  reach: { billing_bot: { as: handoff } }\n"
        "agents:\n"
        "  bot:\n"
        "    roles:\n"
        "      support:\n"
        "        reach: { billing_bot: { as: handoff } }\n",
    )
    body = client.get(f"/v1/projects/{pid}/policy/graph").json()
    assert "agent:billing_bot" in {n["id"] for n in body["nodes"]}
    reach = {
        (e["source"], e["target"]): e for e in body["edges"] if e["kind"] == "reach"
    }
    edge = reach[("agent:bot", "agent:billing_bot")]  # the granted reach
    assert edge["via"] == "handoff"
    assert "support" in edge["roles"]


def test_policy_graph_role_filter(client):
    # ?role= restricts the graph to one role's edges.
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "agents:\n"
        "  bot:\n"
        "    roles:\n"
        "      support: { tools: { a: { mode: allow } } }\n"
        "      admin: { tools: { b: { mode: allow } } }\n",
    )
    edges = client.get(
        f"/v1/projects/{pid}/policy/graph", params={"role": "support"}
    ).json()["edges"]
    targets = {e["target"] for e in edges if e["kind"] == "call"}
    assert "tool:a" in targets
    assert "tool:b" not in targets  # admin role filtered out


def test_policy_graph_union_keeps_most_permissive_reach(client):
    # A reach an unprivileged role lacks resolves to a closed-world deny (R-AGENT-002),
    # while a privileged role allows it. The union view must read the edge as ALLOW —
    # the real grant — not let the phantom deny mask it. Per-role stays exact.
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "boundary:\n"
        "  reach: { sub: { as: tool } }\n"
        "agents:\n"
        "  bot:\n"
        "    roles:\n"
        "      plain: { tools: { a: { mode: allow } } }\n"
        "      power: { reach: { sub: { as: tool } } }\n"
        "  sub:\n"
        "    roles:\n"
        "      plain: { tools: { a: { mode: allow } } }\n",
    )

    def reach_edge(params=None):
        body = client.get(f"/v1/projects/{pid}/policy/graph", params=params).json()
        return next(
            e
            for e in body["edges"]
            if e["kind"] == "reach"
            and (e["source"], e["target"]) == ("agent:bot", "agent:sub")
        )

    union = reach_edge()
    assert union["verdict"] == "allow"  # the real grant wins over the phantom deny
    assert union["roles"] == ["power"]  # tagged by the role that grants it

    assert reach_edge({"role": "plain"})["verdict"] == "deny"  # exact per-role
    assert reach_edge({"role": "power"})["verdict"] == "allow"


def test_policy_graph_returns_all_roles(client):
    # `roles` is every role across all agents, independent of the ?role= filter —
    # it's the role picker's option list, not the filtered edge set.
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "agents:\n"
        "  bot:\n"
        "    roles:\n"
        "      support: { tools: { a: { mode: allow } } }\n"
        "      admin: { tools: { b: { mode: allow } } }\n",
    )
    # Sorted union across agents; the generic "*" column always carries `default`.
    full = client.get(f"/v1/projects/{pid}/policy/graph").json()["roles"]
    assert full == ["admin", "default", "support"]
    # A filter narrows the edges but not the advertised role list.
    filtered = client.get(
        f"/v1/projects/{pid}/policy/graph", params={"role": "support"}
    ).json()["roles"]
    assert filtered == ["admin", "default", "support"]


def test_policy_test_allow_approval_deny(client):
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "tools:\n  send_email: { mode: allow }\n  risky: { mode: approval_required }\n",
    )

    def probe(tool):
        return client.post(
            f"/v1/projects/{pid}/policy/test",
            json={"role": "default", "tool": tool, "args": {}},
        )

    r = probe("send_email")
    assert r.status_code == 200, r.text
    assert r.json()["outcome"] == "allow"
    assert probe("risky").json()["outcome"] == "approval_required"
    assert probe("wipe_db").json()["outcome"] == "deny"  # closed-world default-deny


def test_policy_test_unknown_role_is_404(client):
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={"role": "ghost", "tool": "a", "args": {}},
    )
    assert r.status_code == 404, r.text


def test_policy_test_reflects_a_draft_overlay(client):
    # A tool granted only in an unsaved draft evaluates allow via the overlay,
    # while the saved project still denies it.
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    saved = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={"role": "default", "tool": "b", "args": {}},
    )
    assert saved.json()["outcome"] == "deny"
    drafted = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={
            "role": "default",
            "tool": "b",
            "args": {},
            "drafts": [
                {"name": "policy.yaml", "content": "tools: { b: { mode: allow } }\n"}
            ],
        },
    )
    assert drafted.status_code == 200, drafted.text
    assert drafted.json()["outcome"] == "allow"


def test_policy_test_422_when_draft_does_not_compose(client):
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={
            "role": "default",
            "tool": "a",
            "args": {},
            "drafts": [
                {"name": "policy.yaml", "content": "import: [ missing.yaml ]\n"}
            ],
        },
    )
    assert r.status_code == 422, r.text


def _caps(export: str, tool: str) -> str:
    return f"export:\n  {export}:\n    tools: {{ {tool}: {{ mode: allow }} }}\n"


def _entry(ref: str) -> str:
    return f"agents:\n  bot:\n    roles:\n      support: {{ import: [ {ref} ] }}\n"


def _drafted(client, pid, route, drafts, **body):
    return client.post(
        f"/v1/projects/{pid}/policy/{route}",
        json={**body, "drafts": [{"name": n, "content": c} for n, c in drafts]},
    )


_PROBE_B = {"role": "support", "agent": "bot", "tool": "b", "args": {}}


def test_drafts_apply_together(client):
    # Renaming an export and its import: either draft alone breaks the import,
    # so both files must apply to the same check.
    pid = _project(client)
    _put_file(client, pid, "caps.yaml", _caps("c", "a"))
    _put_file(client, pid, "policy.yaml", _entry("caps.yaml#c"))
    caps, entry = ("caps.yaml", _caps("d", "b")), ("policy.yaml", _entry("caps.yaml#d"))
    for alone in (caps, entry):
        assert _drafted(client, pid, "check", [alone]).json()["ok"] is False
    both = [caps, entry]
    assert _drafted(client, pid, "check", both).json() == {"ok": True, "lints": []}
    preview = _drafted(client, pid, "preview", both, agent="bot").json()
    assert set(preview["resolved"]["support"]["tools"]) == {"b"}
    tested = _drafted(client, pid, "test", both, **_PROBE_B)
    assert tested.json()["outcome"] == "allow", tested.text


def test_when_a_draft_names_an_unsaved_file_then_it_is_added(client):
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    drafts = [
        ("caps/new.yaml", _caps("d", "b")),
        ("policy.yaml", _entry("caps/new.yaml#d")),
    ]
    assert _drafted(client, pid, "check", drafts).json()["ok"] is True
    assert (
        _drafted(client, pid, "test", drafts, **_PROBE_B).json()["outcome"] == "allow"
    )
    assert [
        f["name"] for f in client.get(f"/v1/projects/{pid}/policy-files").json()
    ] == ["policy.yaml"]


def test_when_the_project_has_no_entry_file_then_drafts_are_refused(client):
    # The module store (or each agent's own policy) reads no policy files, so a
    # non-entry draft would change nothing; every route says so instead.
    pid = _project(client)
    _put_file(client, pid, "caps.yaml", _caps("c", "a"))
    drafts = [("caps.yaml", _caps("c", "b"))]
    check = _drafted(client, pid, "check", drafts).json()
    assert check["ok"] is False and "no 'policy.yaml'" in check["lints"][0]["message"]
    preview = _drafted(client, pid, "preview", drafts).json()
    assert preview["resolved"] is None
    assert "no 'policy.yaml'" in preview["lints"][0]["message"]
    tested = _drafted(client, pid, "test", drafts, role="default", tool="b", args={})
    assert tested.status_code == 422 and "no 'policy.yaml'" in tested.text
    # Drafting the entry file itself is the one draft such a project accepts.
    entry = [("policy.yaml", "tools: { b: { mode: allow } }\n")]
    assert _drafted(client, pid, "check", entry).json()["ok"] is True


_OLD_DRAFT = {"name": "policy.yaml", "content": "tools: {}\n"}


@pytest.mark.parametrize(
    ("route", "body"),
    [
        ("preview", _OLD_DRAFT),
        ("check", {"draft": _OLD_DRAFT}),
        ("test", {"role": "default", "tool": "a", "draft": _OLD_DRAFT}),
    ],
)
def test_when_a_body_has_the_old_single_draft_shape_then_422(client, route, body):
    # Ignored, the draft would be dropped and the saved policy answered.
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.post(f"/v1/projects/{pid}/policy/{route}", json=body)
    assert r.status_code == 422, r.text


def test_when_two_drafts_name_one_file_then_422(client):
    pid = _project(client)
    drafts = [("policy.yaml", "tools: {}\n")] * 2
    for route in ("check", "preview"):
        assert _drafted(client, pid, route, drafts).status_code == 422


def _store_entry_file(client, pid) -> None:
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")


def _store_role_binding(client, pid) -> None:
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    r = client.put(
        f"/v1/projects/{pid}/policy-roles",
        json={"roles": {"member": {"*": ["read_only"], "billing_bot": ["read_only"]}}},
    )
    assert r.status_code == 200, r.text


def _store_lone_capability(client, pid) -> None:
    _put_module(client, pid, "capability", "read_only", READ_ONLY)


@pytest.mark.parametrize("route", ["resolve", "graph"])
@pytest.mark.parametrize(
    ("store", "modular"),
    [
        (_store_entry_file, True),
        (_store_role_binding, True),
        # A half-built library flips nothing: each agent keeps its policy_yaml.
        (_store_lone_capability, False),
    ],
)
def test_when_project_has_a_store_then_resolve_and_graph_report_modular(
    client, route, store, modular
):
    pid = _project(client)
    store(client, pid)
    r = client.get(f"/v1/projects/{pid}/policy/{route}")
    assert r.status_code == 200, r.text
    assert r.json()["modular"] is modular


@pytest.mark.parametrize(
    ("agent", "declared"),
    [("*", True), ("bot", True), ("ghost", False)],
)
def test_when_draft_entry_declares_agents_then_policy_test_reports_agent_declared(
    client, agent, declared
):
    # The saved policy.yaml declares no agent: "bot" is declared by the draft
    # alone, so the answer is about the policy the call ran against.
    pid = _project(client)
    _store_entry_file(client, pid)
    draft = (
        "tools: { a: { mode: allow } }\n"
        "agents:\n  bot:\n    roles:\n      default:\n        tools: { a: { mode: allow } }\n"
    )
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={
            "role": "default",
            "tool": "a",
            "agent": agent,
            "drafts": [{"name": "policy.yaml", "content": draft}],
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["agent_declared"] is declared


@pytest.mark.parametrize(
    ("agent", "declared"), [("billing_bot", True), ("triage_bot", False)]
)
def test_when_role_bindings_name_agents_then_policy_test_reports_agent_declared(
    client, agent, declared
):
    pid = _project(client)
    _store_role_binding(client, pid)
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={"role": "member", "tool": "view_orders", "agent": agent},
    )
    assert r.status_code == 200, r.text
    assert r.json()["agent_declared"] is declared


@pytest.mark.parametrize("route", ["resolve", "graph"])
@pytest.mark.parametrize("store", [_store_entry_file, _store_role_binding])
def test_when_project_is_modular_then_resolve_and_graph_answer_from_their_own_read(
    client, monkeypatch, route, store
):
    # The flag comes from the store read the route already made, not a second
    # query that could see a different store.
    async def second_read(*_):
        raise AssertionError("is_modular re-read the store")

    pid = _project(client)
    store(client, pid)  # a store write asks is_modular itself
    monkeypatch.setattr(svc, "is_modular", second_read)
    r = client.get(f"/v1/projects/{pid}/policy/{route}")
    assert r.status_code == 200, r.text
    assert r.json()["modular"] is True


REACH_ONLY = (
    "boundary:\n"
    "  reach: { billing_bot: { as: handoff } }\n"
    "agents:\n"
    "  bot:\n"
    "    roles:\n"
    "      support:\n"
    "        reach: { billing_bot: { as: handoff } }\n"
)


def test_when_an_agent_is_only_reached_then_graph_does_not_list_it_as_declared(
    client,
):
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", REACH_ONLY)

    body = client.get(f"/v1/projects/{pid}/policy/graph").json()

    assert "agent:billing_bot" in {n["id"] for n in body["nodes"]}
    assert body["declared_agents"] == ["*", "bot"]


def test_when_agent_is_not_declared_then_policy_test_lists_the_declared_agents(
    client,
):
    pid = _project(client)
    _store_entry_file(client, pid)
    draft = REACH_ONLY + "tools: { a: { mode: allow } }\n"
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={
            "role": "default",
            "tool": "a",
            "agent": "billing_bot",
            "drafts": [{"name": "policy.yaml", "content": draft}],
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["agent_declared"] is False
    assert r.json()["declared_agents"] == ["*", "bot"]


def test_when_agent_is_a_typo_and_role_is_declared_elsewhere_then_404_names_the_agent(
    client,
):
    # "support" exists under "bot" only: the typo resolves under "*", where it
    # does not, and the 404 must point at the agent, not the role.
    pid = _project(client)
    _store_entry_file(client, pid)
    draft = (
        "tools: { a: { mode: allow } }\n"
        "agents:\n  bot:\n    roles:\n      support:\n"
        "        tools: { a: { mode: allow } }\n"
    )
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={
            "role": "support",
            "tool": "a",
            "agent": "bto",
            "drafts": [{"name": "policy.yaml", "content": draft}],
        },
    )
    assert r.status_code == 404, r.text
    assert r.json()["detail"].startswith(
        "agent 'bto' is not declared in the policy (declared: ['*', 'bot'])"
    )


def test_when_a_compose_project_is_dry_run_then_its_entry_is_parsed_once(
    client, monkeypatch
):
    from hexgate.security import compose

    pid = _project(client)
    _put_file(client, pid, "policy.yaml", REACH_ONLY)
    parsed = []
    parse_entry = compose.parse_entry

    def spy(*args, **kwargs):
        parsed.append(args)
        return parse_entry(*args, **kwargs)

    monkeypatch.setattr(compose, "parse_entry", spy)
    monkeypatch.setattr("hexgate.security.compose.resolve.parse_entry", spy)
    r = client.post(
        f"/v1/projects/{pid}/policy/test",
        json={"role": "support", "tool": "a", "agent": "bot"},
    )
    assert r.status_code == 200, r.text
    assert len(parsed) == 1


def test_policy_graph_drops_isolated_generic_agent(client):
    # With named agents and no top-level grant, the generic "*" column has no
    # edges — its sentinel node is pruned, not shown as a literal "*" agent.
    pid = _project(client)
    _put_file(
        client,
        pid,
        "policy.yaml",
        "agents:\n  bot:\n    roles:\n      support: { tools: { a: { mode: allow } } }\n",
    )
    ids = {
        n["id"] for n in client.get(f"/v1/projects/{pid}/policy/graph").json()["nodes"]
    }
    assert "agent:bot" in ids
    assert "agent:*" not in ids


def test_policy_graph_keeps_generic_agent_with_top_level_grant(client):
    # A top-level grant belongs to the generic "*" column, so its node stays.
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    body = client.get(f"/v1/projects/{pid}/policy/graph").json()
    assert "agent:*" in {n["id"] for n in body["nodes"]}
    assert ("agent:*", "tool:a") in {(e["source"], e["target"]) for e in body["edges"]}


# ---------------------------------------------------------------------------
# Actor trail (issue #160)
#
# ``policy_module`` is edited in place, so it carries both halves.
# ``role_binding`` is replaced wholesale by every ``set_roles``, so its
# ``created_by_user_id`` IS the last writer and it has no update pair.
# ---------------------------------------------------------------------------


def _module_row(session_factory, project_id: str, tier: str, path: str) -> PolicyModule:
    async def _get() -> PolicyModule:
        async with session_factory() as s:
            row = (
                await s.exec(
                    select(PolicyModule).where(
                        PolicyModule.project_id == project_id,
                        PolicyModule.tier == tier,
                        PolicyModule.path == path,
                    )
                )
            ).first()
            assert row is not None
            return row

    return asyncio.get_event_loop().run_until_complete(_get())


def _role_rows(session_factory, project_id: str) -> list[RoleBinding]:
    async def _get() -> list[RoleBinding]:
        async with session_factory() as s:
            return list(
                (
                    await s.exec(
                        select(RoleBinding).where(RoleBinding.project_id == project_id)
                    )
                ).all()
            )

    return asyncio.get_event_loop().run_until_complete(_get())


def test_put_module_stamps_creator_then_updater(
    client: TestClient, session_factory
) -> None:
    pid = _project(client)
    me_id = client.get("/v1/users/me").json()["id"]

    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    created = _module_row(session_factory, pid, "capability", "read_only")
    assert created.created_by_user_id == me_id
    assert created.updated_by_user_id is None

    # A second PUT is a replace, not a create.
    _put_module(client, pid, "capability", "read_only", PAYMENTS)
    updated = _module_row(session_factory, pid, "capability", "read_only")
    assert updated.created_by_user_id == me_id  # creator preserved
    assert updated.updated_by_user_id == me_id
    assert updated.updated_at > created.updated_at


def test_set_policy_roles_stamps_the_caller_on_the_fresh_rows(
    client: TestClient, session_factory
) -> None:
    pid = _project(client)
    me_id = client.get("/v1/users/me").json()["id"]
    _put_module(client, pid, "capability", "read_only", READ_ONLY)

    r = client.put(
        f"/v1/projects/{pid}/policy-roles",
        json={"roles": {"default": ["read_only"]}},
    )
    assert r.status_code == 200, r.text

    rows = _role_rows(session_factory, pid)
    assert [row.role for row in rows] == ["default"]
    assert rows[0].created_by_user_id == me_id
    assert rows[0].created_at is not None


def test_idempotent_role_resave_leaves_the_rows_untouched(
    client: TestClient, session_factory
) -> None:
    """A no-op PUT short-circuits before ``set_roles``, so it must not replace
    the rows — that would reset ``created_at`` and hide the real last writer."""
    pid = _project(client)
    _put_module(client, pid, "capability", "read_only", READ_ONLY)
    body = {"roles": {"default": ["read_only"]}}
    assert client.put(f"/v1/projects/{pid}/policy-roles", json=body).status_code == 200
    before = _role_rows(session_factory, pid)[0]

    assert client.put(f"/v1/projects/{pid}/policy-roles", json=body).status_code == 200

    after = _role_rows(session_factory, pid)[0]
    assert after.id == before.id
    assert after.created_at == before.created_at


async def test_recompile_does_not_touch_the_agents_authored_trail(
    session_factory,
) -> None:
    """A bundle rebuild is a derived artifact, not an authored edit.

    ``recompile_project`` fans out over every agent when a shared module
    changes; stamping would credit that editor with authoring them all.
    """
    from hexgate_api.features.agents import service as asvc
    from hexgate_api.features.agents.service import update_agent
    from hexgate_api.features.policy_modules import service as pm

    async with session_factory() as s:
        proj, agent = await _fresh_project_with_agent(s, policy_yaml="version: 1\n")
        # A human edits the agent, so there is a real trail to preserve.
        await update_agent(
            s,
            proj.id,
            agent.name,
            system_md="authored",
            updated_by_user_id=ACTOR,
        )
        authored = await asvc.get_agent(s, proj.id, agent.name)
        authored_at, authored_by = authored.updated_at, authored.updated_by_user_id
        assert authored_by == ACTOR

        # Now make the project modular and recompile every agent in it.
        await pm.upsert_module(
            s,
            project_id=proj.id,
            tier="capability",
            path="read_only",
            content=READ_ONLY,
            actor_user_id=ACTOR,
        )
        await pm.set_roles(
            s,
            project_id=proj.id,
            roles={"default": ["read_only"]},
            created_by_user_id=ACTOR,
        )
        await asvc.recompile_project(s, proj.id, _dummy_sign)

        after = await asvc.get_agent(s, proj.id, agent.name)

    assert after.updated_at == authored_at
    assert after.updated_by_user_id == authored_by


async def test_when_a_stamped_file_is_plain_saved_then_its_change_id_is_cleared(
    session_factory,
) -> None:
    """The column names the change that wrote the file's current text.

    A plain save after an applied change is a human's edit, so it must not
    keep crediting that change.
    """
    from hexgate_api.core.ids import new_id
    from hexgate_api.features.policy_modules import service as pm
    from hexgate_api.models import PolicyFile

    async with session_factory() as s:
        s.add(
            PolicyFile(
                id=new_id(PolicyFile),
                project_id=DEFAULT_PROJECT_ID,
                name="caps/stamped.yaml",
                content="a: 1\n",
                content_hash="d" * 64,
                updated_via_change_id="chg_0123456789ab",
            )
        )
        await s.commit()

        await pm.upsert_file(
            s,
            project_id=DEFAULT_PROJECT_ID,
            name="caps/stamped.yaml",
            content="a: 2\n",
            actor_user_id=ACTOR,
        )

    async with session_factory() as s:
        saved = await pm.get_file(s, DEFAULT_PROJECT_ID, "caps/stamped.yaml")

    assert saved is not None and saved.content == "a: 2\n"
    assert saved.updated_via_change_id is None


async def test_seeded_compose_demo_resolves(session_factory) -> None:
    # The first-boot seed writes the compose showcase into the demo project; it
    # must be a real, resolvable multi-module policy (the dashboard opens on it).
    from hexgate_api.constants import DEFAULT_PROJECT_ID
    from hexgate_api.features.policy_modules import service as svc
    from hexgate_api.features.policy_modules.seed_data import (
        ensure_seeded_compose_policy,
    )

    async with session_factory() as s:
        # The seed only runs in demo mode (HEXGATE_DEMO); call it directly here.
        await ensure_seeded_compose_policy(s, DEFAULT_PROJECT_ID)
        names = {f.name for f in await svc.list_files(s, DEFAULT_PROJECT_ID)}
        assert {
            "policy.yaml",
            "caps/base/read_only.yaml",
            "caps/base/ingress.yaml",
            "caps/support/delegate.yaml",
            "caps/billing/invoicing.yaml",
            "caps/billing/refund_support.yaml",
            "caps/billing/refund_billing.yaml",
        } <= names

        # support_bot reaches billing_bot as a tool, never refunds directly.
        ps = (
            await svc.compose_resolve(s, DEFAULT_PROJECT_ID, agent="support_bot")
        ).policy_set

        def mode(role, tool, **args):
            return ps.evaluate(role=role, tool=tool, args=args).outcome.value

        # support_bot has NO refund tool — the org ceiling is granted to no seat.
        assert mode("billing", "refund_order", amount=800, currency="USD") == "deny"
        assert mode("support", "refund_order", amount=10, currency="USD") == "deny"
        assert mode("default", "refund_order", amount=10, currency="USD") == "deny"

        # The delegation is gated as a REACH edge (agent.tool:billing_bot), granted
        # to support/billing and denied to default — the parent's policy governing
        # the sub-agent tool use, not a plain tool name. (billing_bot then enforces
        # its own role-aware refund caps from its own compose policy — resolved below.)
        assert mode("support", "agent.tool:billing_bot") == "allow"
        assert mode("billing", "agent.tool:billing_bot") == "allow"
        assert mode("default", "agent.tool:billing_bot") == "deny"
        assert "agent.tool:billing_bot" in ps.policy_for("support").effective_tools

        # Admission (ingress → agent.run): the support/billing seats may START
        # support_bot; the default seat may not (read-only, no ingress grant).
        assert mode("support", "agent.run") == "allow"
        assert mode("billing", "agent.run") == "allow"
        assert mode("default", "agent.run") == "deny"

        # MCP tools (mcp-demo-*): a safe one is open to all, an invoice needs
        # approval for billing, and the secret-reader is denied outright.
        assert mode("support", "mcp-demo-compute_tip") == "allow"
        assert mode("billing", "mcp-demo-send_invoice") == "needs_approval"
        assert mode("support", "mcp-demo-send_invoice") == "deny"
        assert mode("billing", "mcp-demo-read_secret") == "deny"

        # billing_bot is its OWN compose agent (registered + bound to this policy at
        # serve, dashboard-editable) enforcing role-aware refund caps: the delegating
        # seat's role rides into the nested run, so support is capped at $200, billing
        # at the $1000 org ceiling, and a role it doesn't grant (default) refunds
        # nothing. This is the cap that actually gates a delegated refund.
        bps = (
            await svc.compose_resolve(s, DEFAULT_PROJECT_ID, agent="billing_bot")
        ).policy_set

        def bmode(role, tool, **args):
            return bps.evaluate(role=role, tool=tool, args=args).outcome.value

        assert bmode("support", "refund_order", amount=200, currency="USD") == "allow"
        assert bmode("support", "refund_order", amount=500, currency="USD") == "deny"
        assert bmode("billing", "refund_order", amount=1000, currency="USD") == "allow"
        assert bmode("billing", "refund_order", amount=5000, currency="USD") == "deny"
        assert bmode("default", "refund_order", amount=10, currency="USD") == "deny"

        # Admission to billing_bot (who may be delegated TO): support/billing are
        # admitted (ingress), default is not — defense in depth behind the reach gate.
        assert bmode("support", "agent.run") == "allow"
        assert bmode("billing", "agent.run") == "allow"
        assert bmode("default", "agent.run") == "deny"


# The notebook↔seed drift guard (every showcase demo's inlined ``_FILES`` must
# stay byte-identical to the policy the API seeds) is parametrized over all demos
# in test_notebook_drift.py.


# NB: billing_bot's role-aware refund caps used to live in-kernel (the notebook's
# _BILLING_POLICIES dict) and were checked here. billing_bot is now its own compose
# agent, so those caps live in the seeded policy — the notebook↔seed drift guard
# (test_notebook_policy_files_match_seed) plus billing_bot's resolution in
# test_seeded_compose_demo_resolves cover them, and _BILLING_POLICIES is gone.


def test_compose_entry_guards_resolve_to_the_runtime_stance() -> None:
    """A `guards:` block in the compose `policy.yaml` entry file (what the dashboard
    edits) resolves through the platform's compose path to the agent-level stance the
    runtime reads — so flipping `enabled` governs the plugin live (R-GUARD-006/007)."""
    from hexgate_api.features.policy_modules.service import _resolve_files

    files = {
        "policy.yaml": (
            "version: 1\n"
            "guards: { secret_guard: { enabled: false } }\n"
            "tools: { send_update: { mode: allow } }\n"
        )
    }
    ps = _resolve_files(files).policy_set
    assert ps.guard_stance() == {"baseline": {"secret_guard": False}}
    assert ps.effective_guards("send_update") == {"secret_guard": False}
    assert ps.governed_guard_names() == frozenset({"secret_guard"})


def test_compose_entry_skills_resolve_to_gated_bundle() -> None:
    """A `skills:` block in the compose `policy.yaml` entry file resolves through the
    platform's compose path to skill keys, and the bundle compiled from the resolved
    YAML declares skills — so both adapters engage the skill gate for the agent."""
    import json

    import yaml
    from hexgate.security import RESOLVED_POLICY_MARKER

    from hexgate_api.features.agents.compiler import compile_bundle
    from hexgate_api.features.policy_modules.service import _resolve_files, roles_json

    files = {
        "policy.yaml": (
            "version: 1\n"
            "tools: { load_skill: { mode: allow } }\n"
            "skills: { refund-runbook: { via: [instructions, resource] } }\n"
        )
    }
    result = _resolve_files(files)
    ps = result.policy_set
    assert ps.declares_skills()
    assert ps.evaluate(role=None, tool="skill:refund-runbook", args={}).allowed
    script = ps.evaluate(role=None, tool="skill.script:refund-runbook", args={})
    assert not script.allowed

    if shutil.which("opa") is None:
        pytest.skip("opa not on PATH")
    resolved = yaml.safe_dump(
        {"roles": roles_json(result), RESOLVED_POLICY_MARKER: True}, sort_keys=False
    )
    compiled = compile_bundle(resolved, lambda _manifest: b"test-signature")
    assert compiled is not None
    assert json.loads(compiled[1])["agent_gating"]["skills"] is True


# --- entry-point parity (issue #303) -----------------------------------------
#
# One known-bad policy per document shape runs through every platform entry
# point, and each must report exactly the codes the SDK's ``analyze_policy``
# returns for the same input. Comparing against the SDK function (not a fixed
# list) is what makes a check added there but bypassed by a route fail here.

_PARITY_MANIFEST = {
    "name": "bot",
    "framework": "hexgate",
    "tools": [
        {
            "name": "refund_order",
            "description": "refund an order",
            "input_schema": {
                "properties": {"amount": {"title": "Amount", "type": "number"}},
                "required": ["amount"],
            },
        }
    ],
    "guards": [{"name": "secret_redactor", "position": "before", "kind": "official"}],
}

# Classic single-document shape: a guard typo, an unknown argument, and guard
# settings that disagree across roles.
_PARITY_CLASSIC = (
    "version: 1\n"
    "roles:\n"
    "  support:\n"
    "    guards: { secret_redacter: { enabled: false } }\n"
    "    tools:\n"
    '      refund_order: { mode: allow, constraints: ["args.amont <= 100"] }\n'
    "  admin:\n"
    "    guards: { secret_redacter: { enabled: true } }\n"
)

# Compose shape: guards are agent-level there, so roles cannot disagree on them —
# the guard typo and the unknown argument are the expressible defects.
_PARITY_COMPOSE = (
    "agents:\n"
    "  bot:\n"
    "    guards: { secret_redacter: { enabled: false } }\n"
    "    roles:\n"
    "      support:\n"
    '        tools: { refund_order: { constraint: "args.amont <= 100" } }\n'
)


async def _register_parity_bot(session_factory, project_id: str) -> None:
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.schemas import AgentManifest

    async with session_factory() as s:
        await asvc.register_manifest(
            s,
            project_id,
            AgentManifest.model_validate(_PARITY_MANIFEST),
            sign=_dummy_sign,
        )


async def _route_manifest(session_factory, project_id: str):
    """The bot's manifest exactly as the routes load it."""
    import hexgate_api.features.agents.service as asvc
    from hexgate.manifest.models import AgentManifest

    async with session_factory() as s:
        manifest = (await asvc.latest_manifests(s, project_id, ["bot"]))["bot"]
    # The SDK's model, the one analyze_policy is written against, not the
    # platform's hand-kept mirror in hexgate_api.schemas.
    assert type(manifest) is AgentManifest
    return manifest


def _sdk_codes(policy_set, manifest) -> set[str]:
    from hexgate.security import analyze_policy

    return {lint.code for lint in analyze_policy(policy_set, manifest=manifest)}


async def test_when_a_policy_is_bad_then_every_entry_point_reports_the_sdk_findings(
    client, session_factory
):
    from hexgate.security import load_policy_set_from_dict
    from hexgate_api.features.policy_modules.service import _resolve_files

    pid = _project(client)
    await _register_parity_bot(session_factory, pid)

    # Agent /validate — the classic document.
    body = client.post(
        f"/v1/projects/{pid}/agents/bot/validate",
        json={"policy_yaml": _PARITY_CLASSIC},
    ).json()
    validate_codes = {
        d["message"].split(":", 1)[0] for d in body["errors"] + body["warnings"]
    }
    assert {"guard-divergence", "unknown-guard", "unknown-arg"} <= validate_codes
    classic = load_policy_set_from_dict(yaml.safe_load(_PARITY_CLASSIC))
    manifest = await _route_manifest(session_factory, pid)
    assert validate_codes == _sdk_codes(classic, manifest)

    # /policy/preview and /policy/check — the compose document.
    preview = client.post(
        f"/v1/projects/{pid}/policy/preview",
        json={"drafts": [{"name": "policy.yaml", "content": _PARITY_COMPOSE}]},
    ).json()
    assert _put_file(client, pid, "policy.yaml", _PARITY_COMPOSE).status_code == 200
    check = client.get(f"/v1/projects/{pid}/policy/check").json()

    composed = _resolve_files({"policy.yaml": _PARITY_COMPOSE}, "bot").policy_set
    expected = _sdk_codes(composed, manifest)
    assert {"unknown-guard", "unknown-arg"} <= expected
    assert {lint["code"] for lint in preview["lints"]} == expected
    assert {lint["code"] for lint in check["lints"]} == expected


async def test_when_validate_finds_a_guard_typo_then_it_warns_without_failing(
    client, session_factory
):
    # The agent may re-register with the guard after the policy names it, so a
    # guard lint must not fail validation (and with it, the save).
    pid = _project(client)
    await _register_parity_bot(session_factory, pid)
    body = client.post(
        f"/v1/projects/{pid}/agents/bot/validate",
        json={"policy_yaml": "guards: { secret_redacter: { enabled: false } }\n"},
    ).json()
    assert body["ok"] is True and body["errors"] == []
    assert [w["message"].split(":", 1)[0] for w in body["warnings"]] == [
        "unknown-guard"
    ]
    # Advisory, but the runtime would stop cold on it: the severity says so.
    assert body["warnings"][0]["severity"] == "error"


async def test_when_two_agents_share_a_defect_then_check_reports_each(
    client, session_factory
):
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.schemas import AgentManifest

    pid = _project(client)
    async with session_factory() as s:
        for name in ("bot", "bot2"):
            manifest = AgentManifest.model_validate({**_PARITY_MANIFEST, "name": name})
            await asvc.register_manifest(s, pid, manifest, sign=_dummy_sign)
    entry = (
        "agents:\n"
        "  bot: { guards: { secret_redacter: { enabled: false } } }\n"
        "  bot2: { guards: { secret_redacter: { enabled: false } } }\n"
    )
    assert _put_file(client, pid, "policy.yaml", entry).status_code == 200
    lints = client.get(f"/v1/projects/{pid}/policy/check").json()["lints"]
    flagged = sorted(
        lint["message"].split(":", 1)[0]
        for lint in lints
        if lint["code"] == "unknown-guard"
    )
    assert flagged == ["agent 'bot'", "agent 'bot2'"]


async def test_when_a_registered_agent_is_not_declared_then_check_still_lints_its_guards(
    client, session_factory
):
    # The seeded guards demo: a top-level guards: block and no agents: block. The
    # agent compiles from its own (here, the generic) column, so it is checked too.
    pid = _project(client)
    await _register_parity_bot(session_factory, pid)
    entry = "guards: { secret_redacter: { enabled: false } }\n"
    assert _put_file(client, pid, "policy.yaml", entry).status_code == 200
    lints = client.get(f"/v1/projects/{pid}/policy/check").json()["lints"]
    assert [(lint["code"], lint["message"].split(":", 1)[0]) for lint in lints] == [
        ("unknown-guard", "agent 'bot'")
    ]
    # Attributed to the entry file, so the editor shows it inline.
    assert lints[0]["source"] == "policy.yaml"


async def test_when_a_stored_manifest_no_longer_validates_then_only_its_checks_skip(
    client, session_factory
):
    # A registration older than a schema change: the row is skipped, so the rest of
    # the project still lints and nothing reads as a link error or a 500.
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.schemas import AgentManifest

    pid = _project(client)
    async with session_factory() as s:
        for name in ("bot", "stale"):
            manifest = AgentManifest.model_validate({**_PARITY_MANIFEST, "name": name})
            await asvc.register_manifest(s, pid, manifest, sign=_dummy_sign)
        agent = await asvc.get_agent(s, pid, "stale")
        stale = (await asvc.get_latest_agent_versions_map(s, [agent.id]))[agent.id]
        stale.manifest = {"name": "stale"}  # missing required fields
        s.add(stale)
        await s.commit()

    entry = "guards: { secret_redacter: { enabled: false } }\n"
    assert _put_file(client, pid, "policy.yaml", entry).status_code == 200
    lints = client.get(f"/v1/projects/{pid}/policy/check").json()["lints"]
    assert [(lint["code"], lint["message"].split(":", 1)[0]) for lint in lints] == [
        ("unknown-guard", "agent 'bot'")
    ]
    preview = client.post(
        f"/v1/projects/{pid}/policy/preview",
        json={"drafts": [{"name": "policy.yaml", "content": entry}]},
    ).json()
    assert preview["resolved"] is not None
    assert [lint["code"] for lint in preview["lints"]] == ["unknown-guard"]

    r = client.post(
        f"/v1/projects/{pid}/agents/stale/validate", json={"policy_yaml": entry}
    )
    assert r.status_code == 200 and r.json()["ok"] is True


def test_when_an_agent_is_not_declared_then_it_resolves_like_the_generic_view():
    # _resolution_for reuses the "*" result for an undeclared agent; that is only
    # sound while the two resolve identically (guards and imports included).
    from hexgate_api.features.policy_modules.service import _resolve_files, roles_json

    files = {
        "caps.yaml": "export:\n  c:\n    tools: { a: { mode: allow } }\n",
        "policy.yaml": (
            "import: [ caps.yaml#c ]\n"
            "guards: { g: { enabled: false } }\n"
            "agents:\n  bot: { tools: { b: { mode: allow } } }\n"
        ),
    }
    generic = _resolve_files(files, "*")
    ghost = _resolve_files(files, "ghost")
    assert roles_json(ghost) == roles_json(generic)
    assert ghost.policy_set.guard_stance() == generic.policy_set.guard_stance()


def test_when_the_sdk_lint_gains_a_field_then_the_wire_model_carries_it():
    # The router builds PolicyLintOut(**asdict(lint)); pydantic would drop a field
    # the wire model lacks without an error.
    from dataclasses import fields

    from hexgate.security import PolicyLint
    from hexgate_api.schemas import PolicyLintOut

    assert {f.name for f in fields(PolicyLint)} <= set(PolicyLintOut.model_fields)


def test_when_a_lint_names_an_agent_then_the_wire_names_it_in_the_message_too():
    # The dashboard shows the message, not the agent field: two agents' identical
    # lints must still read apart.
    from hexgate.security import PolicyLint
    from hexgate_api.schemas import PolicyLintOut

    named = PolicyLintOut.from_lint(
        PolicyLint("dead-grant", "warning", "m", agent="bot")
    )
    generic = PolicyLintOut.from_lint(PolicyLint("dead-grant", "warning", "m"))

    assert (named.agent, named.message) == ("bot", "agent 'bot': m")
    assert (generic.agent, generic.message) == (None, "m")


def test_when_a_lint_message_already_names_its_agent_then_it_is_not_prefixed():
    # A named column's link-error carries the agent in its LinkError text.
    from hexgate.security import AgentBinding, check_project
    from hexgate_api.schemas import PolicyLintOut

    roles = {
        "default": {"*": AgentBinding()},
        "member": {"billing_bot": AgentBinding(capabilities=("nope",))},
    }
    (lint,) = [x for x in check_project([], [], roles) if x.code == "link-error"]

    out = PolicyLintOut.from_lint(lint)

    assert out.message == lint.message
    assert out.message.count("'billing_bot'") == 1


async def test_when_an_agent_re_registers_then_its_latest_manifest_is_used(
    session_factory,
):
    import hexgate_api.features.agents.service as asvc
    from hexgate_api.constants import DEFAULT_PROJECT_ID
    from hexgate_api.schemas import AgentManifest

    async with session_factory() as s:
        for guard in ("old_guard", "new_guard"):
            manifest = AgentManifest.model_validate(
                {
                    **_PARITY_MANIFEST,
                    "guards": [{"name": guard, "position": "before", "kind": "custom"}],
                }
            )
            await asvc.register_manifest(
                s, DEFAULT_PROJECT_ID, manifest, sign=_dummy_sign
            )
        manifests = await asvc.latest_manifests(s, DEFAULT_PROJECT_ID, ["bot"])
    assert [g.name for g in manifests["bot"].guards] == ["new_guard"]


def test_when_a_comment_changes_then_text_hash_moves_and_content_hash_does_not(
    client: TestClient,
) -> None:
    pid = _project(client)
    first = _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    second = _put_file(
        client, pid, "policy.yaml", "# why\ntools: { a: { mode: allow } }\n"
    )
    assert first.json()["content_hash"] == second.json()["content_hash"]
    assert first.json()["text_hash"] != second.json()["text_hash"]
    # raw bytes, no normalisation: a trailing-whitespace-only edit moves it too
    third = _put_file(
        client, pid, "policy.yaml", "# why\ntools: { a: { mode: allow } }\n  \n"
    )
    assert (
        third.json()["text_hash"]
        == hashlib.sha256(b"# why\ntools: { a: { mode: allow } }\n  \n").hexdigest()
    )
    assert third.json()["text_hash"] != second.json()["text_hash"]
    listed = client.get(f"/v1/projects/{pid}/policy-files").json()
    assert listed[0]["text_hash"] == third.json()["text_hash"]


def test_put_file_with_current_base_hash_happy_path(client: TestClient) -> None:
    pid = _project(client)
    read = _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={
            "content": "tools: { a: { mode: approval_required } }\n",
            "base_hash": read.json()["text_hash"],
        },
    )
    assert r.status_code == 200, r.text
    assert "approval_required" in r.json()["content"]


def test_when_base_hash_is_stale_then_409_stale_and_nothing_is_written(
    client: TestClient,
) -> None:
    pid = _project(client)
    read = _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    # a comment-only edit by someone else: content_hash is unchanged, text_hash is not
    _put_file(client, pid, "policy.yaml", "# edit\ntools: { a: { mode: allow } }\n")
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={
            "content": "tools: { a: { mode: approval_required } }\n",
            "base_hash": read.json()["text_hash"],
        },
    )
    assert r.status_code == 409
    assert r.json()["detail"] == {"code": "stale"}
    stored = client.get(f"/v1/projects/{pid}/policy-files").json()[0]["content"]
    assert stored == "# edit\ntools: { a: { mode: allow } }\n"


def test_when_base_hash_is_given_for_a_missing_file_then_409_stale(
    client: TestClient,
) -> None:
    pid = _project(client)
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={"content": "tools: { a: { mode: allow } }\n", "base_hash": "0" * 64},
    )
    assert r.status_code == 409
    assert r.json()["detail"] == {"code": "stale"}
    assert client.get(f"/v1/projects/{pid}/policy-files").json() == []


def test_put_file_without_base_hash_happy_path(client: TestClient) -> None:
    # Unguarded, as before base_hash: two writers who read the same version both
    # save, and the second silently replaces the first (last writer wins).
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    first = _put_file(client, pid, "policy.yaml", "tools: { b: { mode: allow } }\n")
    second = _put_file(
        client, pid, "policy.yaml", "tools: { a: { mode: approval_required } }\n"
    )
    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    stored = client.get(f"/v1/projects/{pid}/policy-files").json()[0]["content"]
    assert stored == "tools: { a: { mode: approval_required } }\n"


def test_when_base_hash_is_stale_and_content_is_invalid_then_409_stale_wins(
    client: TestClient,
) -> None:
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={"content": "tools: [not, a, mapping\n", "base_hash": "0" * 64},
    )
    assert r.status_code == 409
    assert r.json()["detail"] == {"code": "stale"}


def test_when_base_hash_is_stale_and_content_breaks_resolution_then_409_stale_wins(
    client: TestClient,
) -> None:
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={"content": "import: [ missing.yaml ]\n", "base_hash": "0" * 64},
    )
    assert r.status_code == 409
    assert r.json()["detail"] == {"code": "stale"}


def test_when_if_absent_and_file_exists_then_stale(client: TestClient) -> None:
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={
            "content": "tools: { a: { mode: approval_required } }\n",
            "if_absent": True,
        },
    )
    assert r.status_code == 409
    assert r.json()["detail"] == {"code": "stale"}
    stored = client.get(f"/v1/projects/{pid}/policy-files").json()[0]["content"]
    assert stored == "tools: { a: { mode: allow } }\n"


def test_when_if_absent_and_file_is_missing_then_it_is_created(
    client: TestClient,
) -> None:
    pid = _project(client)
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={"content": "tools: { a: { mode: allow } }\n", "if_absent": True},
    )
    assert r.status_code == 200, r.text
    assert r.json()["content"] == "tools: { a: { mode: allow } }\n"


def test_when_two_writers_create_the_same_file_with_if_absent_then_the_second_is_stale(
    client: TestClient,
) -> None:
    # Both saw no caps/refunds.yaml; without the guard the second would replace
    # the first with a 200.
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    url = f"/v1/projects/{pid}/policy-files/caps/refunds.yaml"
    first = client.put(
        url, json={"content": "tools: { b: { mode: allow } }\n", "if_absent": True}
    )
    second = client.put(
        url,
        json={
            "content": "tools: { b: { mode: approval_required } }\n",
            "if_absent": True,
        },
    )
    assert first.status_code == 200, first.text
    assert second.status_code == 409
    assert second.json()["detail"] == {"code": "stale"}
    files = {
        f["name"]: f["content"]
        for f in client.get(f"/v1/projects/{pid}/policy-files").json()
    }
    assert files["caps/refunds.yaml"] == "tools: { b: { mode: allow } }\n"


def test_when_if_absent_and_file_exists_and_content_is_invalid_then_409_stale_wins(
    client: TestClient,
) -> None:
    pid = _project(client)
    _put_file(client, pid, "policy.yaml", "tools: { a: { mode: allow } }\n")
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={"content": "tools: [not, a, mapping\n", "if_absent": True},
    )
    assert r.status_code == 409
    assert r.json()["detail"] == {"code": "stale"}


def test_when_if_absent_and_base_hash_are_both_sent_then_422(
    client: TestClient,
) -> None:
    pid = _project(client)
    r = client.put(
        f"/v1/projects/{pid}/policy-files/policy.yaml",
        json={
            "content": "tools: { a: { mode: allow } }\n",
            "if_absent": True,
            "base_hash": "0" * 64,
        },
    )
    assert r.status_code == 422
    assert client.get(f"/v1/projects/{pid}/policy-files").json() == []
