"""consumer.py — one _process_poll cycle driven with fakes.

The ordering contract under test: inserts → DLQ sends → offset commit.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from clickhouse_connect.driver.exceptions import OperationalError

from hexgate.tracing import semconv
from tests.jobs.enricher.conftest import (
    FakeConsumer,
    FakeRecord,
    ban_attrs,
    decision_attrs,
    make_request_bytes,
    make_span,
    message_attrs,
    run_attrs,
    usage_attrs,
)


def _record(groups, key: bytes | None = b"proj_1", offset: int = 0) -> FakeRecord:
    return FakeRecord(key=key, value=make_request_bytes(groups), offset=offset)


async def test_process_poll_happy_path_inserts_then_commits(make_job) -> None:
    """All five event types in one poll → five batch inserts, no DLQ,
    one commit, strictly after the inserts."""
    job, clickhouse, consumer, producer, calls = make_job()
    records = [
        _record(
            [
                (semconv.SCOPE_AUDIT, [make_span(decision_attrs())]),
                (semconv.SCOPE_USAGE, [make_span(usage_attrs())]),
                (semconv.SCOPE_BANS, [make_span(ban_attrs())]),
                (semconv.SCOPE_MESSAGES, [make_span(message_attrs())]),
                (semconv.SCOPE_RUNS, [make_span(run_attrs())]),
            ]
        )
    ]

    await job._process_poll(records)

    assert calls == ["insert"] * 5 + ["commit"]
    tables = [c.args[0] for c in clickhouse.insert.call_args_list]
    assert tables == [
        "policy_decision",
        "llm_invocation",
        "ban_enforcement",
        "llm_message",
        "agent_run",
    ]
    assert producer.sent == []
    # project_id from the record key, agent_version_id from the resolver.
    decision_rows = clickhouse.insert.call_args_list[0].args[1]
    assert decision_rows[0][2] == "proj_1"
    assert decision_rows[0][4] == "ver_researcher"
    # The message bucket resolves the same ids the same way.
    message_rows = clickhouse.insert.call_args_list[3].args[1]
    assert message_rows[0][2] == "proj_1"
    assert message_rows[0][4] == "ver_researcher"
    run_rows = clickhouse.insert.call_args_list[4].args[1]
    assert run_rows[0][2] == "proj_1"
    assert run_rows[0][4] == "ver_researcher"


async def test_when_a_poll_holds_only_message_spans_then_one_insert_and_a_commit(
    make_job,
) -> None:
    """The empty decision/usage/ban batches never touch the client, so a
    message-only poll is exactly one insert into llm_message."""
    job, clickhouse, consumer, producer, calls = make_job()
    records = [
        _record(
            [
                (
                    semconv.SCOPE_MESSAGES,
                    [
                        make_span(message_attrs(**{semconv.MESSAGE_SEQ: 0})),
                        make_span(message_attrs(**{semconv.MESSAGE_SEQ: 1})),
                    ],
                )
            ]
        )
    ]

    await job._process_poll(records)

    assert calls == ["insert", "commit"]
    args = clickhouse.insert.call_args
    assert args.args[0] == "llm_message"
    assert len(args.args[1]) == 2
    assert consumer.commits == 1


async def test_when_the_message_insert_fails_then_only_the_unacked_inserts_are_retried(
    make_job,
) -> None:
    """A ClickHouse failure on the fourth insert re-runs only that one: the
    three acked tables are not re-inserted, since usage_minute's views would
    sum a repeated decision twice. The offset commits once."""
    job, clickhouse, consumer, producer, calls = make_job(
        # The first three inserts succeed; the fourth (llm_message) fails once.
        insert_side_effect=[None, None, None, OperationalError("clickhouse blip")]
    )
    records = [
        _record(
            [
                (semconv.SCOPE_AUDIT, [make_span(decision_attrs())]),
                (semconv.SCOPE_USAGE, [make_span(usage_attrs())]),
                (semconv.SCOPE_BANS, [make_span(ban_attrs())]),
                (semconv.SCOPE_MESSAGES, [make_span(message_attrs())]),
            ]
        )
    ]

    await job._process_poll(records)

    # The empty agent_run batch makes no call.
    assert calls == ["insert"] * 4 + ["insert"] + ["commit"]
    tables = [call.args[0] for call in clickhouse.insert.call_args_list]
    assert tables == [
        "policy_decision",
        "llm_invocation",
        "ban_enforcement",
        "llm_message",
        "llm_message",
    ]
    assert consumer.commits == 1


async def test_when_the_same_event_id_arrives_twice_in_one_poll_then_inserted_once(
    make_job,
) -> None:
    # A Collector produce retry whose first attempt landed: two records, same
    # span. ClickHouse only collapses these at insert time if they share a
    # block, so the consumer dedups before building the batch.
    job, clickhouse, consumer, producer, calls = make_job()
    attrs = decision_attrs()
    records = [
        _record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], offset=0),
        _record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], offset=1),
    ]

    await job._process_poll(records)

    decision_rows = clickhouse.insert.call_args_list[0].args[1]
    assert len(decision_rows) == 1
    assert producer.sent == []  # a duplicate is not an error
    assert consumer.commits == 1


async def test_when_a_run_span_arrives_twice_in_one_poll_then_inserted_once(
    make_job,
) -> None:
    """The per-poll dedup is generic, so the new bucket inherits it."""
    job, clickhouse, consumer, producer, calls = make_job()
    attrs = run_attrs()
    records = [
        _record([(semconv.SCOPE_RUNS, [make_span(attrs)])], offset=0),
        _record([(semconv.SCOPE_RUNS, [make_span(attrs)])], offset=1),
    ]

    await job._process_poll(records)

    assert calls == ["insert", "commit"]
    args = clickhouse.insert.call_args
    assert args.args[0] == "agent_run"
    assert len(args.args[1]) == 1


@pytest.mark.parametrize("polls", [1, 2])
async def test_when_two_event_types_share_an_event_id_then_both_are_inserted(
    make_job, polls: int
) -> None:
    # Each type lands in its own table, so a shared id is not a duplicate.
    job, clickhouse, consumer, producer, calls = make_job()
    decision = decision_attrs()
    usage = usage_attrs(**{semconv.EVENT_ID: decision[semconv.EVENT_ID]})
    records = [
        _record([(semconv.SCOPE_AUDIT, [make_span(decision)])], offset=0),
        _record([(semconv.SCOPE_USAGE, [make_span(usage)])], offset=1),
    ]

    if polls == 1:
        await job._process_poll(records)
    else:
        await job._process_poll(records[:1])
        await job._process_poll(records[1:])

    tables = [call.args[0] for call in clickhouse.insert.call_args_list]
    assert len(tables) == 2
    assert len(set(tables)) == 2


async def test_when_two_projects_share_an_event_id_then_both_are_inserted(
    make_job,
) -> None:
    # event_id is client-set; only the record key is auth-derived. A tenant
    # reusing another tenant's id is a different event, not a duplicate.
    job, clickhouse, consumer, producer, calls = make_job()
    attrs = decision_attrs()
    records = [
        _record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], key=b"proj_1"),
        _record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], key=b"proj_2"),
    ]

    await job._process_poll(records)

    decision_rows = clickhouse.insert.call_args_list[0].args[1]
    assert sorted(row[2] for row in decision_rows) == ["proj_1", "proj_2"]


async def test_when_a_span_is_redelivered_in_a_later_poll_then_inserted_once(
    make_job,
) -> None:
    """The main source of double counts: a produce retry lands the copy in a
    later poll, where the per-poll set can't see it. The cross-poll cache must."""
    job, clickhouse, consumer, producer, calls = make_job()
    attrs = decision_attrs()

    await job._process_poll([_record([(semconv.SCOPE_AUDIT, [make_span(attrs)])])])
    await job._process_poll(
        [_record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], offset=1)]
    )

    assert calls == ["insert", "commit", "commit"]
    assert producer.sent == []


async def test_when_two_projects_share_an_event_id_across_polls_then_both_are_inserted(
    make_job,
) -> None:
    job, clickhouse, consumer, producer, calls = make_job()
    attrs = decision_attrs()

    await job._process_poll(
        [_record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], key=b"proj_1")]
    )
    await job._process_poll(
        [_record([(semconv.SCOPE_AUDIT, [make_span(attrs)])], key=b"proj_2")]
    )

    assert calls == ["insert", "commit", "insert", "commit"]


async def test_when_a_poll_stops_before_its_insert_acks_then_its_ids_are_not_remembered(
    monkeypatch, make_job
) -> None:
    """Remembering before the ack would make the replayed poll skip rows that
    were never stored."""
    import hexgate_api.jobs.enricher.consumer as consumer_mod

    job, clickhouse, consumer, producer, calls = make_job(
        insert_side_effect=[OperationalError("down"), OperationalError("still down")]
    )
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]

    async def _stop_instead_of_sleeping(_delay):
        job.request_stop()

    monkeypatch.setattr(consumer_mod.asyncio, "sleep", _stop_instead_of_sleeping)
    await job._process_poll(records)
    assert consumer.commits == 0

    job._stop.clear()
    await job._process_poll(records)

    assert calls == ["insert", "insert", "insert", "commit"]


def test_every_mapped_event_type_has_exactly_one_sink() -> None:
    """A scope mapped to an Event but missing here would be committed and lost."""
    from typing import get_args

    from hexgate_api.jobs.enricher.consumer import _SINKS
    from hexgate_api.jobs.enricher.mapping import Event

    sink_types = [event_type for event_type, _insert in _SINKS]
    assert len(sink_types) == len(set(sink_types))
    assert set(sink_types) == set(get_args(Event))


async def test_when_an_insert_fails_then_it_is_retried_and_committed_once(
    make_job,
) -> None:
    job, clickhouse, consumer, producer, calls = make_job(
        insert_side_effect=[OperationalError("clickhouse briefly down")]
    )
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]

    await job._process_poll(records)

    # First attempt fails, second succeeds; the empty llm/ban batches
    # early-return without touching the client.
    assert calls == ["insert", "insert", "commit"]
    assert consumer.commits == 1


async def test_when_version_resolve_fails_then_retried_and_committed(
    monkeypatch, make_job
) -> None:
    """Postgres gets the same halt-with-backoff posture as ClickHouse and the
    DLQ: a transient failure retries inside the cycle instead of escaping
    run() into a backoff-free restart loop."""
    import hexgate_api.jobs.enricher.consumer as consumer_mod

    job, clickhouse, consumer, producer, calls = make_job()
    attempts = 0

    async def _flaky_resolve(pairs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise ConnectionError("pool exhausted")
        return {pair: "" for pair in pairs}

    monkeypatch.setattr(consumer_mod, "resolve_versions", _flaky_resolve)

    await job._process_poll(
        [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]
    )

    assert attempts == 2
    assert calls == ["insert", "commit"]  # resolve retried, then a normal cycle
    assert consumer.commits == 1


async def test_when_one_span_is_invalid_then_siblings_insert_and_dlq_receives_it(
    make_job,
) -> None:
    bad = decision_attrs()
    del bad[semconv.TOOL_NAME]
    job, clickhouse, consumer, producer, calls = make_job()
    records = [
        _record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs()), make_span(bad)])])
    ]

    await job._process_poll(records)

    assert calls == ["insert", "dlq", "commit"]  # inserts before DLQ before commit
    assert len(clickhouse.insert.call_args_list[0].args[1]) == 1  # sibling survived
    topic, key, envelope = producer.sent[0]
    assert topic == "hexgate.otlp.dlq"
    assert key == b"proj_1"
    assert json.loads(envelope)["error_class"] == "validation"


async def test_when_the_record_key_is_missing_then_each_span_to_dlq_redacted(
    make_job,
) -> None:
    # A keyless record is still a decodable request; it must be parked span by
    # span through the redacting envelope, never as raw bytes.
    job, clickhouse, consumer, producer, calls = make_job()
    secret_args = json.dumps({"password": "hunter2", "query": "q"})
    spans = [
        make_span(decision_attrs(**{semconv.ARGUMENTS: secret_args})),
        make_span(decision_attrs()),
    ]
    records = [_record([(semconv.SCOPE_AUDIT, spans)], key=None)]

    await job._process_poll(records)

    clickhouse.insert.assert_not_called()
    assert len(producer.sent) == 2
    envelopes = [json.loads(sent[2]) for sent in producer.sent]
    assert {env["error_class"] for env in envelopes} == {"missing_key"}
    assert all(env["project_id"] == "" for env in envelopes)
    assert all("record_value_base64" not in env for env in envelopes)
    assert envelopes[0]["span"]["attributes"][semconv.ARGUMENTS] == {
        "password": "[REDACTED]",
        "query": "q",
    }
    assert consumer.commits == 1  # parked, not stuck: the poll still completes


async def test_when_a_keyless_record_is_undecodable_then_whole_record_to_dlq(
    make_job,
) -> None:
    job, clickhouse, consumer, producer, calls = make_job()
    records = [FakeRecord(key=None, value=b"\xff\xff garbage")]

    await job._process_poll(records)

    clickhouse.insert.assert_not_called()
    envelope = json.loads(producer.sent[0][2])
    assert envelope["error_class"] == "decode"
    assert envelope["project_id"] is None
    assert consumer.commits == 1


async def test_when_the_payload_is_undecodable_then_whole_record_to_dlq(
    make_job,
) -> None:
    job, clickhouse, consumer, producer, calls = make_job()
    records = [FakeRecord(key=b"proj_1", value=b"\xff\xff garbage")]

    await job._process_poll(records)

    clickhouse.insert.assert_not_called()
    assert json.loads(producer.sent[0][2])["error_class"] == "decode"
    assert consumer.commits == 1


async def test_when_the_record_value_is_none_then_whole_record_to_dlq(
    make_job,
) -> None:
    # A tombstone/null value from a foreign producer must park like any other
    # undecodable record, not escape as a TypeError and crash-loop the job.
    job, clickhouse, consumer, producer, calls = make_job()
    records = [FakeRecord(key=b"proj_1", value=None)]

    await job._process_poll(records)

    clickhouse.insert.assert_not_called()
    envelope = json.loads(producer.sent[0][2])
    assert envelope["error_class"] == "decode"
    assert envelope["record_value_base64"] == ""  # no bytes to carry
    assert consumer.commits == 1


async def test_when_the_record_key_is_empty_then_spans_parked_as_missing_key(
    make_job,
) -> None:
    # "" is no attribution either: inserted, the rows would be invisible to
    # every project-scoped query.
    job, clickhouse, consumer, producer, calls = make_job()
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])], key=b"")]

    await job._process_poll(records)

    clickhouse.insert.assert_not_called()
    envelope = json.loads(producer.sent[0][2])
    assert envelope["error_class"] == "missing_key"
    assert consumer.commits == 1


async def test_when_the_record_key_is_not_utf8_then_spans_parked_as_missing_key(
    make_job,
) -> None:
    # A garbled key is as unattributable as no key: the spans park through the
    # redacting missing_key path instead of UnicodeDecodeError killing run().
    job, clickhouse, consumer, producer, calls = make_job()
    records = [
        _record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])], key=b"\xff\xfe")
    ]

    await job._process_poll(records)

    clickhouse.insert.assert_not_called()
    envelope = json.loads(producer.sent[0][2])
    assert envelope["error_class"] == "missing_key"
    assert consumer.commits == 1


async def test_when_the_agent_version_is_unresolved_then_inserted_with_empty_string(
    make_job,
) -> None:
    job, clickhouse, consumer, producer, calls = make_job(unresolved=True)
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]

    await job._process_poll(records)

    decision_rows = clickhouse.insert.call_args_list[0].args[1]
    assert decision_rows[0][4] == ""
    assert consumer.commits == 1


# ---------------------------------------------------------------------------
# run() lifecycle + the two availability-critical failure branches
# ---------------------------------------------------------------------------


async def _noop(*_args, **_kwargs):
    return None


class _LifecycleConsumer(FakeConsumer):
    """FakeConsumer plus the lifecycle surface run() touches. Serves one
    poll of `records`, then requests a stop so run() returns."""

    def __init__(self, calls, records, topics, job_ref):
        super().__init__(calls)
        self._records = records
        self._topics = topics
        self._job_ref = job_ref
        self.started = self.stopped = False

    async def start(self):
        self.started = True

    async def stop(self):
        self.stopped = True

    async def topics(self):
        return self._topics

    async def getmany(self, timeout_ms, max_records):
        self._job_ref[0].request_stop()  # one poll, then exit the loop
        return {"tp0": self._records} if self._records else {}


def _lifecycle_job(monkeypatch, make_job, *, records, topics):
    job, clickhouse, _consumer, producer, calls = make_job()
    consumer = _LifecycleConsumer(calls, records, topics, [job])
    producer.start = producer.stop = _noop  # type: ignore[attr-defined]
    job._consumer = consumer
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_audit_schema", lambda c: None
    )
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_llm_schema", lambda c: None
    )
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_messages_schema", lambda c: None
    )
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_agent_runs_schema", lambda c: None
    )
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.engine", SimpleNamespace(dispose=_noop)
    )
    return job, clickhouse, consumer, calls


async def test_run_happy_path_processes_a_poll_then_stops_cleanly(
    monkeypatch, make_job
) -> None:
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]
    job, clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch,
        make_job,
        records=records,
        topics={"hexgate.otlp.raw", "hexgate.otlp.dlq"},
    )

    await job.run()

    assert consumer.started and consumer.stopped
    assert calls == ["insert", "commit"]


async def test_when_run_builds_the_kafka_clients_then_both_are_sized_for_the_topic_limit(
    monkeypatch, make_job
) -> None:
    """aiokafka defaults the consumer's per-partition fetch and the producer's
    request size to 1 MiB each, under the topics' 8 MiB max.message.bytes. A
    record the broker accepted but the consumer cannot fetch stalls that
    partition permanently, so these kwargs are load-bearing, not tuning — and
    the fakes the other lifecycle tests inject would hide their absence.

    This pins the kwargs to the constant, not the constant to the broker: the
    8 MiB itself lives in platform/redpanda/init/create-topics.sh, and no test
    reads that script, so the two staying equal is a comment-level invariant."""
    from hexgate_api.jobs.enricher.consumer import _MAX_RECORD_BYTES

    job, _clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch,
        make_job,
        records=[],
        topics={"hexgate.otlp.raw", "hexgate.otlp.dlq"},
    )
    producer = job._producer
    # Drop the injected clients so run() builds real ones through the patched
    # constructors below, which record the kwargs and hand back the fakes.
    job._consumer = job._producer = None
    seen: dict[str, dict] = {}

    def _fake_consumer(*_args, **kwargs):
        seen["consumer"] = kwargs
        return consumer

    def _fake_producer(*_args, **kwargs):
        seen["producer"] = kwargs
        return producer

    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.AIOKafkaConsumer", _fake_consumer
    )
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.AIOKafkaProducer", _fake_producer
    )

    await job.run()

    assert seen["consumer"]["max_partition_fetch_bytes"] == _MAX_RECORD_BYTES
    assert seen["producer"]["max_request_size"] == _MAX_RECORD_BYTES


async def test_when_a_topic_is_missing_then_run_fails_fast(
    monkeypatch, make_job
) -> None:
    from hexgate_api.jobs.enricher.consumer import TopicsMissing

    job, clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch, make_job, records=[], topics={"hexgate.otlp.raw"}
    )

    with pytest.raises(TopicsMissing) as exc:
        await job.run()

    assert "hexgate.otlp.dlq" in str(exc.value)
    assert "make redpanda-topics" in str(exc.value)
    assert consumer.stopped  # finally-block cleanup still ran


async def test_when_two_tables_are_stale_then_run_reports_both_gaps_at_once(
    monkeypatch, make_job
) -> None:
    # The per-feature checks are aggregated: a volume behind on both
    # policy_decision and llm_invocation must name both in one boot, not one
    # per restart.
    from hexgate_api.core.clickhouse import SchemaOutOfDate

    job, clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch,
        make_job,
        records=[],
        topics={"hexgate.otlp.raw", "hexgate.otlp.dlq"},
    )

    def _audit_stale(_client):
        raise SchemaOutOfDate({"policy_decision": ["deciding_role"]})

    def _llm_stale(_client):
        raise SchemaOutOfDate({"llm_invocation": ["latency_ms"]})

    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_audit_schema", _audit_stale
    )
    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_llm_schema", _llm_stale
    )

    with pytest.raises(SchemaOutOfDate) as exc:
        await job.run()

    assert exc.value.missing == {
        "policy_decision": ["deciding_role"],
        "llm_invocation": ["latency_ms"],
    }
    assert not consumer.started  # the check runs before any broker connect


async def test_when_the_llm_message_table_is_missing_then_run_refuses_to_start(
    monkeypatch, make_job
) -> None:
    """The table ships as a hand-applied migration; a stage that skipped it
    must fail at boot, not halt its partition on the first message span."""
    from hexgate_api.core.clickhouse import SchemaOutOfDate

    job, clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch,
        make_job,
        records=[],
        topics={"hexgate.otlp.raw", "hexgate.otlp.dlq"},
    )

    def _table_absent(_client):
        raise SchemaOutOfDate({"llm_message": ["event_id", "input_messages"]})

    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_messages_schema", _table_absent
    )

    with pytest.raises(SchemaOutOfDate) as exc:
        await job.run()

    assert exc.value.missing == {"llm_message": ["event_id", "input_messages"]}
    assert not consumer.started


async def test_when_the_agent_run_table_is_missing_then_run_refuses_to_start(
    monkeypatch, make_job
) -> None:
    """Migration 0004 is hand-applied too; skipping it must fail at boot."""
    from hexgate_api.core.clickhouse import SchemaOutOfDate

    job, clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch,
        make_job,
        records=[],
        topics={"hexgate.otlp.raw", "hexgate.otlp.dlq"},
    )

    def _table_absent(_client):
        raise SchemaOutOfDate({"agent_run": ["event_id", "run_id"]})

    monkeypatch.setattr(
        "hexgate_api.jobs.enricher.consumer.verify_agent_runs_schema", _table_absent
    )

    with pytest.raises(SchemaOutOfDate) as exc:
        await job.run()

    assert exc.value.missing == {"agent_run": ["event_id", "run_id"]}
    assert not consumer.started


async def test_when_the_producer_fails_to_start_then_the_consumer_still_stops(
    monkeypatch, make_job
) -> None:
    from aiokafka.errors import KafkaConnectionError

    job, clickhouse, consumer, calls = _lifecycle_job(
        monkeypatch,
        make_job,
        records=[],
        topics={"hexgate.otlp.raw", "hexgate.otlp.dlq"},
    )

    async def _refuse_to_start():
        raise KafkaConnectionError("producer bootstrap unreachable")

    job._producer.start = _refuse_to_start  # type: ignore[method-assign]

    with pytest.raises(KafkaConnectionError):
        await job.run()

    # The consumer had already joined the group; it must leave it.
    assert consumer.started and consumer.stopped


async def test_when_stop_is_requested_mid_outage_then_no_commit(
    monkeypatch, make_job
) -> None:
    """The data-loss guard: a SIGTERM while ClickHouse is down must exit the
    retry loop WITHOUT committing, so the poll replays after restart."""
    import hexgate_api.jobs.enricher.consumer as consumer_mod

    job, clickhouse, consumer, producer, calls = make_job(
        insert_side_effect=[OperationalError("down"), OperationalError("still down")]
    )
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]

    async def _stop_instead_of_sleeping(_delay):
        job.request_stop()

    # The first failure sleeps; hijack that sleep to request the stop.
    monkeypatch.setattr(consumer_mod.asyncio, "sleep", _stop_instead_of_sleeping)

    await job._process_poll(records)

    assert consumer.commits == 0
    assert producer.sent == []


def _one_bad_span_record():
    bad = decision_attrs()
    del bad[semconv.TOOL_NAME]
    return _record([(semconv.SCOPE_AUDIT, [make_span(bad)])])


async def test_when_a_dlq_send_fails_then_it_is_retried_and_committed_once(
    make_job,
) -> None:
    from aiokafka.errors import KafkaTimeoutError

    job, clickhouse, consumer, producer, calls = make_job(
        send_side_effect=[KafkaTimeoutError("dlq leader unavailable")]
    )

    await job._process_poll([_one_bad_span_record()])

    # First send fails, second lands; the envelope is written exactly once.
    assert calls == ["dlq", "dlq", "commit"]
    assert len(producer.sent) == 1
    assert consumer.commits == 1


async def test_when_a_dlq_envelope_is_too_large_then_dropped_and_committed(
    make_job,
) -> None:
    """MessageSizeTooLargeError is client-side and permanent: no retry can
    ever land the envelope, so it is dropped (the source record still holds
    the original bytes) and the poll completes instead of wedging."""
    from aiokafka.errors import MessageSizeTooLargeError

    job, clickhouse, consumer, producer, calls = make_job(
        send_side_effect=[MessageSizeTooLargeError()]
    )

    await job._process_poll([_one_bad_span_record()])

    assert calls == ["dlq", "commit"]  # one attempt, no retry loop
    assert producer.sent == []  # dropped, not delivered
    assert consumer.commits == 1


async def test_when_stop_is_requested_mid_dlq_outage_then_no_commit(
    monkeypatch, make_job
) -> None:
    """Same guard as the ClickHouse path: a SIGTERM while the DLQ topic is
    unreachable must leave the offset uncommitted so the poll replays."""
    import hexgate_api.jobs.enricher.consumer as consumer_mod
    from aiokafka.errors import KafkaTimeoutError

    job, clickhouse, consumer, producer, calls = make_job(
        send_side_effect=[KafkaTimeoutError("down"), KafkaTimeoutError("still down")]
    )

    async def _stop_instead_of_sleeping(_delay):
        job.request_stop()

    monkeypatch.setattr(consumer_mod.asyncio, "sleep", _stop_instead_of_sleeping)

    await job._process_poll([_one_bad_span_record()])

    assert consumer.commits == 0
    assert producer.sent == []


async def test_when_commit_fails_on_rebalance_then_poll_is_dropped_not_fatal(
    make_job,
) -> None:
    from aiokafka.errors import CommitFailedError

    job, clickhouse, consumer, producer, calls = make_job()

    async def _failing_commit():
        raise CommitFailedError("rebalance")

    consumer.commit = _failing_commit  # type: ignore[method-assign]
    records = [_record([(semconv.SCOPE_AUDIT, [make_span(decision_attrs())])])]

    await job._process_poll(records)  # no raise: the new owner replays it

    assert calls == ["insert"]
