"""Observed ctx.* attribute history: keys and types per agent, never values.

Unit and endpoint tests drive a mocked ClickHouse client; the integration tests
(@pytest.mark.integration) are the proof that the SQL is right on a real server.
"""

from __future__ import annotations

import re
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest
from clickhouse_connect.driver.exceptions import ClickHouseError
from fastapi.testclient import TestClient
from pydantic import ValidationError

from hexgate_api.core import keystore as keystore_mod
from hexgate_api.core.clickhouse import ZERO_RUN_ID
from hexgate_api.core.db import get_session
from hexgate_api.core.keystore import FileKeyStore
from hexgate_api.deps.clickhouse import require_clickhouse
from hexgate_api.deps.identity import require_user
from hexgate_api.deps.org import require_org_member
from hexgate_api.features.audit import router as audit_router
from hexgate_api.features.audit import service as audit
from hexgate_api.features.audit.service import (
    OBSERVED_KEYS_MAX,
    context_attributes_seen,
)
from hexgate_api.main import app
from hexgate_api.query_scope import WINDOW_HOURS
from hexgate_api.schemas import ContextAttributesHistory, DecisionEvent

_PROJECT = "proj_test"
_AGENT = "example_agent"
_PATH = f"/v1/projects/{_PROJECT}/agents/{_AGENT}/context-attributes"
_COUNTS, _KEYS, _RECENT = 0, 1, 2
_SHARED_PARAMS = ("pid", "since", "agent", "zero_run", "trunc_flag", "trunc_size")
_TRUNCATION_MARKER_KEYS = ("_truncated", "original_bytes", "preview")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _result(rows: list[tuple]) -> MagicMock:
    result = MagicMock()
    result.result_rows = rows
    return result


def _queue(
    fake: MagicMock,
    counts: tuple = (0, 0),
    keys: list[tuple] | None = None,
    recent: list[tuple] | None = None,
) -> None:
    """Answer the three queries in their issue order: counts, keys, recent."""
    fake.query.side_effect = [
        _result([counts]),
        _result(keys or []),
        _result(recent or []),
    ]


def _call(fake: MagicMock, index: int) -> tuple[str, dict]:
    call = fake.query.call_args_list[index]
    return call.args[0], call.kwargs["parameters"]


def _seen(fake: MagicMock, *, limit: int = 20) -> dict:
    return context_attributes_seen(
        fake, project_id=_PROJECT, agent=_AGENT, since_hours=24, limit=limit
    )


# ---------------------------------------------------------------------------
# Unit — service against a mocked client
# ---------------------------------------------------------------------------


def test_scope_is_bound_once_and_shared() -> None:
    fake = MagicMock()
    _queue(fake)
    _seen(fake)
    params = [_call(fake, i)[1] for i in (_COUNTS, _KEYS, _RECENT)]
    for name in _SHARED_PARAMS:
        assert params[0][name] == params[1][name] == params[2][name], name


def test_every_query_filters_by_agent_and_non_empty_bag() -> None:
    fake = MagicMock()
    _queue(fake)
    _seen(fake)
    for index in (_COUNTS, _KEYS, _RECENT):
        sql, params = _call(fake, index)
        assert "agent_name = {agent:String}" in sql
        assert "attributes != ''" in sql
        assert params["agent"] == _AGENT


def _strip_value_safe_sql(sql: str) -> str:
    """Remove the runs subquery and every JSON*() call: what's left must not
    name a bag. Repeated so nested calls unwrap from the inside out."""
    stripped = re.sub(r"SELECT if\(run_id.*?GROUP BY run_key", "", sql)
    previous = None
    while previous != stripped:
        previous = stripped
        stripped = re.sub(r"JSON\w+\([^()]*\)", "", stripped)
    return stripped


def test_no_query_selects_a_raw_bag() -> None:
    fake = MagicMock()
    _queue(fake)
    _seen(fake)
    for index in (_KEYS, _RECENT):
        leftover = _strip_value_safe_sql(_call(fake, index)[0])
        assert not re.search(r"\b(bag|attributes)\b", leftover), leftover


def test_truncation_marker_keys_bind_from_constants() -> None:
    fake = MagicMock()
    _queue(fake)
    _seen(fake)
    counts_sql, params = _call(fake, _COUNTS)
    assert params["trunc_flag"] == "_truncated"
    assert params["trunc_size"] == "original_bytes"
    assert audit._READABLE_BAG_SQL in counts_sql
    for index in (_KEYS, _RECENT):
        assert audit._READABLE_BAG_SQL in _call(fake, index)[0]


def test_share_divides_by_runs_total() -> None:
    fake = MagicMock()
    _queue(fake, counts=(4, 1), keys=[("dept", ["string"], 3, datetime(2026, 1, 1))])
    assert _seen(fake)["keys"][0]["share"] == 0.75

    _queue(fake, counts=(0, 0), keys=[("dept", ["string"], 3, datetime(2026, 1, 1))])
    assert _seen(fake)["keys"][0]["share"] == 0.0


def test_keys_cap_sets_keys_truncated() -> None:
    fake = MagicMock()
    row = ("k", ["string"], 1, datetime(2026, 1, 1))

    _queue(fake, counts=(1, 0), keys=[row] * (OBSERVED_KEYS_MAX + 1))
    data = _seen(fake)
    assert len(data["keys"]) == OBSERVED_KEYS_MAX
    assert data["keys_truncated"] is True
    assert _call(fake, _KEYS)[1]["lim"] == OBSERVED_KEYS_MAX + 1

    fake.reset_mock()
    _queue(fake, counts=(1, 0), keys=[row] * OBSERVED_KEYS_MAX)
    assert _seen(fake)["keys_truncated"] is False


def test_a_value_where_a_type_belongs_fails_validation() -> None:
    """G7, structural side: a SQL regression returning a value can't be sent."""
    fake = MagicMock()
    _queue(
        fake,
        counts=(1, 0),
        recent=[(uuid.uuid4(), datetime(2026, 1, 1), [("dept", "finance")])],
    )
    with pytest.raises(ValidationError):
        ContextAttributesHistory(agent=_AGENT, window="7d", **_seen(fake))


def test_zero_run_id_reads_as_none_and_types_are_sorted() -> None:
    fake = MagicMock()
    naive = datetime(2026, 1, 1, 12, 0)
    _queue(
        fake,
        counts=(1, 0),
        keys=[("level", ["string", "integer"], 1, naive)],
        recent=[(ZERO_RUN_ID, naive, [("level", "integer")])],
    )
    data = _seen(fake)
    assert data["keys"][0]["types"] == ["integer", "string"]
    assert data["keys"][0]["last_seen"].tzinfo is not None
    assert data["recent"][0]["run_id"] is None
    assert data["recent"][0]["occurred_at"].tzinfo is not None
    assert data["recent"][0]["attributes"] == {"level": "integer"}


# ---------------------------------------------------------------------------
# Endpoint — router against a mocked client
# ---------------------------------------------------------------------------


@pytest.fixture
def fake_clickhouse() -> MagicMock:
    return MagicMock()


@pytest.fixture
def client(fake_clickhouse: MagicMock, tmp_path) -> TestClient:
    """ClickHouse stubbed; the real require_org_member chain needs a keystore."""
    app.dependency_overrides[require_clickhouse] = lambda: fake_clickhouse
    original_keystore = keystore_mod.keystore
    keystore_mod.keystore = FileKeyStore(base_dir=tmp_path / "keystore")
    keystore_mod.keystore.ensure_keypair()
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()
        keystore_mod.keystore = original_keystore


@pytest.fixture
def member(client: TestClient) -> TestClient:
    app.dependency_overrides[require_org_member] = lambda: MagicMock()
    return client


class _FakeAuthSession:
    """Just enough async-session surface for require_org_member."""

    def __init__(self, project: object, membership: object) -> None:
        self._project = project
        self._membership = membership

    async def get(self, _model: object, _pk: object) -> object:
        return self._project

    async def exec(self, _stmt: object) -> MagicMock:
        result = MagicMock()
        result.first.return_value = self._membership
        return result


def test_rejects_anonymous(client: TestClient, fake_clickhouse: MagicMock) -> None:
    r = client.get(_PATH)
    assert r.status_code == 401
    fake_clickhouse.query.assert_not_called()


def test_member_is_200(client: TestClient, fake_clickhouse: MagicMock) -> None:
    app.dependency_overrides[require_user] = lambda: MagicMock()
    app.dependency_overrides[get_session] = lambda: _FakeAuthSession(
        MagicMock(org_id="org_1"), MagicMock()
    )
    _queue(fake_clickhouse)
    r = client.get(_PATH)
    assert r.status_code == 200, r.text
    assert r.json() == {
        "agent": _AGENT,
        "window": "7d",
        "runs_total": 0,
        "unparsable_rows": 0,
        "keys": [],
        "keys_truncated": False,
        "recent": [],
    }


@pytest.mark.parametrize(
    ("asked", "bound"),
    [(0, 1), (10_000, audit_router._CONTEXT_ATTRIBUTES_MAX_RECENT)],
)
def test_limit_is_clamped(
    member: TestClient, fake_clickhouse: MagicMock, asked: int, bound: int
) -> None:
    _queue(fake_clickhouse)
    r = member.get(_PATH, params={"limit": asked})
    assert r.status_code == 200, r.text
    assert _call(fake_clickhouse, _RECENT)[1]["lim"] == bound


def test_window_defaults_to_7d_and_rejects_unknown(
    member: TestClient, fake_clickhouse: MagicMock
) -> None:
    _queue(fake_clickhouse)
    r = member.get(_PATH)
    assert r.status_code == 200, r.text
    assert r.json()["window"] == "7d"
    since = _call(fake_clickhouse, _COUNTS)[1]["since"]
    expected = _now() - timedelta(hours=WINDOW_HOURS["7d"])
    assert abs(since - expected) < timedelta(minutes=1)

    assert member.get(_PATH, params={"window": "1y"}).status_code == 422


def test_clickhouse_error_returns_503(
    member: TestClient, fake_clickhouse: MagicMock
) -> None:
    fake_clickhouse.query.side_effect = ClickHouseError("unavailable")
    r = member.get(_PATH)
    assert r.status_code == 503
    assert "unavailable" in r.json()["detail"]


def test_agent_name_with_reserved_characters_round_trips(
    member: TestClient, fake_clickhouse: MagicMock
) -> None:
    _queue(fake_clickhouse)
    r = member.get(f"/v1/projects/{_PROJECT}/agents/my%20agent/context-attributes")
    assert r.status_code == 200, r.text
    assert r.json()["agent"] == "my agent"
    assert _call(fake_clickhouse, _COUNTS)[1]["agent"] == "my agent"


# ---------------------------------------------------------------------------
# Integration — real ClickHouse (opt-in via marker)
# ---------------------------------------------------------------------------


def _decision(
    agent: str = _AGENT, run_id: uuid.UUID | None = None, **overrides: object
) -> DecisionEvent:
    return DecisionEvent(
        event_id=str(uuid.uuid4()),
        occurred_at=_now(),
        agent_name=agent,
        tool_name="read_file",
        outcome="allow",
        run_id=run_id,
        **overrides,
    )


def _delete_project(clickhouse_client: object, project_id: str) -> None:
    clickhouse_client.command(
        "ALTER TABLE policy_decision DELETE WHERE project_id = {pid:String}",
        parameters={"pid": project_id},
    )


def _real_clickhouse() -> object:
    from hexgate_api.core.clickhouse import get_clickhouse

    return get_clickhouse()


def _insert(clickhouse_client: object, project_id: str, *events: DecisionEvent) -> None:
    for event in events:
        audit.insert_decision(
            clickhouse_client,
            event=event,
            project_id=project_id,
            agent_version_id="v-context-attributes",
        )


@pytest.mark.integration
def test_real_clickhouse_keys_types_and_runs() -> None:
    clickhouse_client = _real_clickhouse()
    project_id = f"test_proj_{uuid.uuid4().hex[:8]}"
    run_a, run_b = uuid.uuid4(), uuid.uuid4()
    bag_a = {
        "department": "finance",
        "clearance_level": 3,
        "vip": True,
        "regions": ["eu"],
    }
    _insert(
        clickhouse_client,
        project_id,
        _decision(run_id=run_a, attributes=bag_a),
        _decision(run_id=run_a, attributes=bag_a),
        _decision(
            run_id=run_b, attributes={"department": "hr", "clearance_level": "3"}
        ),
        _decision(attributes={"department": "ops"}),
        _decision(agent="other_agent", attributes={"other_agent_key": "x"}),
    )
    try:
        data = context_attributes_seen(
            clickhouse_client,
            project_id=project_id,
            agent=_AGENT,
            since_hours=24,
            limit=20,
        )
        keys = {k["key"]: k for k in data["keys"]}
        assert data["runs_total"] == 3
        assert data["unparsable_rows"] == 0
        assert keys["department"]["runs"] == 3
        assert keys["department"]["types"] == ["string"]
        assert keys["clearance_level"]["types"] == ["integer", "string"]
        assert keys["clearance_level"]["runs"] == 2
        assert keys["vip"]["types"] == ["boolean"]
        assert keys["regions"]["types"] == ["array[string]"]
        assert "other_agent_key" not in keys
        assert len(data["recent"]) == 3
        assert {r["run_id"] for r in data["recent"]} == {run_a, run_b, None}
        by_run = {r["run_id"]: r["attributes"] for r in data["recent"]}
        assert by_run[run_a] == {
            "department": "string",
            "clearance_level": "integer",
            "vip": "boolean",
            "regions": "array[string]",
        }
        ContextAttributesHistory(agent=_AGENT, window="24h", **data)
    finally:
        _delete_project(clickhouse_client, project_id)


@pytest.mark.integration
def test_real_clickhouse_never_returns_a_value() -> None:
    """G7: no stored value, nor the truncation preview, reaches the response."""
    clickhouse_client = _real_clickhouse()
    project_id = f"test_proj_{uuid.uuid4().hex[:8]}"
    _insert(
        clickhouse_client,
        project_id,
        _decision(run_id=uuid.uuid4(), attributes={"department": "G7-CANARY-VALUE"}),
        _decision(
            run_id=uuid.uuid4(),
            attributes={
                "_truncated": True,
                "original_bytes": 9000,
                "preview": '{"ssn": "G7-CANARY-PREVIEW"',
            },
        ),
    )
    app.dependency_overrides[require_clickhouse] = lambda: clickhouse_client
    app.dependency_overrides[require_org_member] = lambda: MagicMock()
    try:
        r = TestClient(app).get(
            f"/v1/projects/{project_id}/agents/{_AGENT}/context-attributes"
        )
        assert r.status_code == 200, r.text
        assert "G7-CANARY-VALUE" not in r.text
        assert "G7-CANARY-PREVIEW" not in r.text
        body = r.json()
        assert body["unparsable_rows"] == 1
        assert body["runs_total"] == 1
        keys = {k["key"] for k in body["keys"]}
        assert keys == {"department"}
        assert not keys & {*_TRUNCATION_MARKER_KEYS, "ssn"}
    finally:
        app.dependency_overrides.clear()
        _delete_project(clickhouse_client, project_id)


def _raw_row(project_id: str, attributes: str, event: DecisionEvent) -> list:
    """A row with a bag only a direct writer could store, bypassing DecisionEvent."""
    row = audit._decision_row(event, project_id=project_id, agent_version_id="v-raw")
    row[audit._DECISION_COLUMNS.index("attributes")] = attributes
    return row


@pytest.mark.integration
def test_real_clickhouse_odd_shapes_are_other_or_unparsable() -> None:
    clickhouse_client = _real_clickhouse()
    project_id = f"test_proj_{uuid.uuid4().hex[:8]}"
    invalid = _decision(run_id=uuid.uuid4())
    odd = _decision(run_id=uuid.uuid4())
    rows = [
        _raw_row(project_id, '{"a":', invalid),
        # A retry of the same event: must not count twice.
        _raw_row(project_id, '{"a":', invalid),
        _raw_row(project_id, "[1,2]", _decision(run_id=uuid.uuid4())),
        _raw_row(
            project_id, '{"f": 2.5, "n": null, "o": {"x": 1}, "mixed": ["a", 1]}', odd
        ),
        _raw_row(
            project_id, '{"f": 2.5, "n": null, "o": {"x": 1}, "mixed": ["a", 1]}', odd
        ),
    ]
    clickhouse_client.insert(
        audit.DECISION_TABLE, rows, column_names=audit._DECISION_COLUMNS
    )
    try:
        data = context_attributes_seen(
            clickhouse_client,
            project_id=project_id,
            agent=_AGENT,
            since_hours=24,
            limit=20,
        )
        assert data["unparsable_rows"] == 2
        assert data["runs_total"] == 1
        keys = {k["key"]: k for k in data["keys"]}
        assert set(keys) == {"f", "n", "o", "mixed"}
        for key in keys.values():
            assert key["types"] == ["other"]
            assert key["runs"] == 1
    finally:
        _delete_project(clickhouse_client, project_id)
