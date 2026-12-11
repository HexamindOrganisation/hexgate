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
from hexgate_api.core.clickhouse import ZERO_RUN_ID, get_clickhouse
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
_SHARED_PARAMS = (
    "pid",
    "since",
    "snapshot_ms",
    "agent",
    "zero_run",
    "trunc_flag",
    "trunc_size",
)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _result(rows: list[tuple]) -> MagicMock:
    result = MagicMock()
    result.result_rows = rows
    return result


def _queue(
    fake: MagicMock,
    counts: tuple = (0, 0, 0),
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


def _seen(client: object, *, project_id: str = _PROJECT, limit: int = 20) -> dict:
    return context_attributes_seen(
        client, project_id=project_id, agent=_AGENT, since_hours=24, limit=limit
    )


# ---------------------------------------------------------------------------
# Unit — service against a mocked client
# ---------------------------------------------------------------------------


@pytest.fixture
def issued() -> list[tuple[str, dict]]:
    """The (sql, params) of the three queries one empty read issues, in order."""
    fake = MagicMock()
    _queue(fake)
    _seen(fake)
    return [_call(fake, i) for i in (_COUNTS, _KEYS, _RECENT)]


def test_scope_is_bound_once_and_shared(issued: list[tuple[str, dict]]) -> None:
    counts, keys, recent = (params for _, params in issued)
    for name in _SHARED_PARAMS:
        assert counts[name] == keys[name] == recent[name], name


def test_every_query_filters_by_agent(issued: list[tuple[str, dict]]) -> None:
    for sql, params in issued:
        assert "agent_name = {agent:String}" in sql
        assert params["agent"] == _AGENT


def test_only_the_bag_queries_drop_runs_without_attributes(
    issued: list[tuple[str, dict]],
) -> None:
    """runs_total keeps runs that sent no attributes; keys and recent read bags."""
    counts_sql = issued[_COUNTS][0]
    assert not counts_sql.endswith(f"AND {audit._HAS_BAG_SQL}")
    assert f"uniqExactIf({audit._RUN_KEY_SQL}, {audit._HAS_BAG_SQL})" in counts_sql
    assert f"{audit._HAS_BAG_SQL} AND NOT ({audit._READABLE_BAG_SQL})" in counts_sql
    for sql, _ in issued[_KEYS:]:
        assert f"AND {audit._HAS_BAG_SQL} AND" in sql


def test_every_query_reads_the_same_snapshot(issued: list[tuple[str, dict]]) -> None:
    """A row landing between the queries can't reach one and miss another, so a
    key's runs never exceed runs_total."""
    for sql, _ in issued:
        assert audit._SNAPSHOT_SQL in sql


def _strip_value_safe_sql(sql: str) -> str:
    """Remove the runs subquery and every JSON*() call: what's left must not
    name a bag. Repeated so nested calls unwrap from the inside out."""
    stripped = re.sub(r"SELECT if\(run_id.*?GROUP BY run_key", "", sql)
    previous = None
    while previous != stripped:
        previous = stripped
        stripped = re.sub(r"JSON\w+\([^()]*\)", "", stripped)
    return stripped


def test_no_query_selects_a_raw_bag(issued: list[tuple[str, dict]]) -> None:
    for sql, _ in issued[_KEYS:]:
        leftover = _strip_value_safe_sql(sql)
        assert not re.search(r"\b(bag|attributes)\b", leftover), leftover


def test_runs_carry_key_types_not_bags(issued: list[tuple[str, dict]]) -> None:
    """A whole bag per run held through GROUP BY costs GiBs on a busy agent."""
    for sql, _ in issued[_KEYS:]:
        assert "argMax(attributes" not in sql
        assert "AS key_types" in sql


def test_every_query_is_bounded() -> None:
    fake = MagicMock()
    _queue(fake)
    _seen(fake)
    for call in fake.query.call_args_list:
        assert call.kwargs["settings"] == audit._CONTEXT_ATTRIBUTES_QUERY_SETTINGS


def test_truncation_marker_keys_bind_from_constants(
    issued: list[tuple[str, dict]],
) -> None:
    """The SDK's marker names (hexgate/audit.py), pinned as literals."""
    params = issued[_COUNTS][1]
    assert params["trunc_flag"] == "_truncated"
    assert params["trunc_size"] == "original_bytes"
    for sql, _ in issued:
        assert audit._READABLE_BAG_SQL in sql


def test_share_divides_by_runs_total() -> None:
    fake = MagicMock()
    row = ("dept", ["string"], 3, datetime(2026, 1, 1))
    _queue(fake, counts=(4, 1, 0), keys=[row])
    assert _seen(fake)["keys"][0]["share"] == 0.75

    _queue(fake, counts=(0, 0, 0), keys=[row])
    assert _seen(fake)["keys"][0]["share"] == 0.0


def test_keys_cap_sets_keys_truncated() -> None:
    fake = MagicMock()
    row = ("k", ["string"], 1, datetime(2026, 1, 1))

    _queue(fake, counts=(1, 0, 0), keys=[row] * (OBSERVED_KEYS_MAX + 1))
    data = _seen(fake)
    assert len(data["keys"]) == OBSERVED_KEYS_MAX
    assert data["keys_truncated"] is True
    assert _call(fake, _KEYS)[1]["lim"] == OBSERVED_KEYS_MAX + 1

    _queue(fake, counts=(1, 0, 0), keys=[row] * OBSERVED_KEYS_MAX)
    assert _seen(fake)["keys_truncated"] is False


def test_a_value_where_a_type_belongs_fails_without_echoing_it() -> None:
    """A SQL regression returning a value where a type belongs can't be sent,
    and the error that stops it doesn't carry the value into the log."""
    fake = MagicMock()
    _queue(
        fake,
        counts=(1, 0, 0),
        recent=[(uuid.uuid4(), datetime(2026, 1, 1), [("dept", "finance-CANARY")])],
    )
    with pytest.raises(ValidationError) as caught:
        ContextAttributesHistory(agent=_AGENT, window="7d", **_seen(fake))
    assert "finance-CANARY" not in str(caught.value)
    assert "finance-CANARY" not in repr(caught.value)


def test_zero_run_id_reads_as_none_and_types_are_sorted() -> None:
    fake = MagicMock()
    naive = datetime(2026, 1, 1, 12, 0)
    _queue(
        fake,
        counts=(1, 0, 0),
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
        "runs_without_attributes": 0,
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


@pytest.fixture
def real_project() -> tuple[object, str]:
    """A real ClickHouse client and a throwaway project, deleted afterwards."""
    clickhouse_client = get_clickhouse()
    project_id = f"test_proj_{uuid.uuid4().hex[:8]}"
    try:
        yield clickhouse_client, project_id
    finally:
        clickhouse_client.command(
            "ALTER TABLE policy_decision DELETE WHERE project_id = {pid:String}",
            parameters={"pid": project_id},
        )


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


def _insert(clickhouse_client: object, project_id: str, *events: DecisionEvent) -> None:
    for event in events:
        audit.insert_decision(
            clickhouse_client,
            event=event,
            project_id=project_id,
            agent_version_id="v-context-attributes",
        )


@pytest.mark.integration
def test_real_clickhouse_keys_types_and_runs(real_project: tuple[object, str]) -> None:
    clickhouse_client, project_id = real_project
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
    data = _seen(clickhouse_client, project_id=project_id)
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


@pytest.mark.integration
def test_real_clickhouse_never_returns_a_value(
    real_project: tuple[object, str],
) -> None:
    """No stored value, nor the truncation preview, reaches the response."""
    clickhouse_client, project_id = real_project
    _insert(
        clickhouse_client,
        project_id,
        _decision(run_id=uuid.uuid4(), attributes={"department": "CANARY-VALUE"}),
        _decision(
            run_id=uuid.uuid4(),
            attributes={
                "_truncated": True,
                "original_bytes": 9000,
                "preview": '{"ssn": "CANARY-PREVIEW"',
            },
        ),
    )
    app.dependency_overrides[require_clickhouse] = lambda: clickhouse_client
    app.dependency_overrides[require_org_member] = lambda: MagicMock()
    try:
        r = TestClient(app).get(
            f"/v1/projects/{project_id}/agents/{_AGENT}/context-attributes"
        )
    finally:
        app.dependency_overrides.clear()
    assert r.status_code == 200, r.text
    assert "CANARY-VALUE" not in r.text
    assert "CANARY-PREVIEW" not in r.text
    body = r.json()
    assert body["unparsable_rows"] == 1
    # The truncated run still counts: it sent attributes, just none readable.
    assert body["runs_total"] == 2
    assert body["runs_without_attributes"] == 0
    # Neither the marker's keys nor anything inside its preview is a key.
    assert {k["key"] for k in body["keys"]} == {"department"}


def _raw_row(project_id: str, attributes: str, event: DecisionEvent) -> list:
    """A row with a bag only a direct writer could store, bypassing DecisionEvent."""
    row = audit._decision_row(event, project_id=project_id, agent_version_id="v-raw")
    row[audit._DECISION_COLUMNS.index("attributes")] = attributes
    return row


@pytest.mark.integration
def test_real_clickhouse_odd_shapes_are_other_or_unparsable(
    real_project: tuple[object, str],
) -> None:
    clickhouse_client, project_id = real_project
    invalid = _raw_row(project_id, '{"a":', _decision(run_id=uuid.uuid4()))
    odd_bag = '{"f": 2.5, "n": null, "o": {"x": 1}, "mixed": ["a", 1]}'
    odd = _raw_row(project_id, odd_bag, _decision(run_id=uuid.uuid4()))
    not_an_object = _raw_row(project_id, "[1,2]", _decision(run_id=uuid.uuid4()))
    # invalid and odd are each stored twice, as a retry would: neither counts twice.
    clickhouse_client.insert(
        audit.DECISION_TABLE,
        [invalid, invalid, not_an_object, odd, odd],
        column_names=audit._DECISION_COLUMNS,
    )
    data = _seen(clickhouse_client, project_id=project_id)
    assert data["unparsable_rows"] == 2
    assert data["runs_total"] == 3
    assert data["runs_without_attributes"] == 0
    keys = {k["key"]: k for k in data["keys"]}
    assert set(keys) == {"f", "n", "o", "mixed"}
    for key in keys.values():
        assert key["types"] == ["other"]
        assert key["runs"] == 1


@pytest.mark.integration
def test_real_clickhouse_runs_without_attributes_lower_the_share(
    real_project: tuple[object, str],
) -> None:
    clickhouse_client, project_id = real_project
    attributed, mixed = uuid.uuid4(), uuid.uuid4()
    _insert(
        clickhouse_client,
        project_id,
        _decision(run_id=attributed, attributes={"department": "finance"}),
        # A run whose first decision carried no bag still counts as attributed.
        _decision(run_id=mixed),
        _decision(run_id=mixed, attributes={"department": "hr"}),
        *(_decision(run_id=uuid.uuid4()) for _ in range(7)),
        _decision(run_id=uuid.uuid4(), attributes={}),
        _decision(),
    )
    data = _seen(clickhouse_client, project_id=project_id)
    assert data["runs_total"] == 11
    assert data["runs_without_attributes"] == 9
    assert data["unparsable_rows"] == 0
    (department,) = data["keys"]
    assert department["runs"] == 2
    assert department["share"] == pytest.approx(2 / 11)
    assert {r["run_id"] for r in data["recent"]} == {attributed, mixed}


@pytest.mark.integration
def test_real_clickhouse_rows_received_after_the_snapshot_are_left_out(
    real_project: tuple[object, str],
) -> None:
    """Stands in for a row arriving mid-read: received_at past the snapshot."""
    clickhouse_client, project_id = real_project
    _insert(clickhouse_client, project_id, _decision(attributes={"seen": "x"}))
    late = _raw_row(project_id, '{"late": "x"}', _decision(run_id=uuid.uuid4()))
    clickhouse_client.insert(
        audit.DECISION_TABLE,
        [[*late, _now() + timedelta(hours=1)]],
        column_names=[*audit._DECISION_COLUMNS, "received_at"],
    )
    data = _seen(clickhouse_client, project_id=project_id)
    assert data["runs_total"] == 1
    assert [k["key"] for k in data["keys"]] == ["seen"]
    assert len(data["recent"]) == 1
