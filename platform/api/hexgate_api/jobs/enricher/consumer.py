"""The enricher's Kafka lifecycle and poll loop.

Correctness contract, in processing order per poll:
decode → per-span map/validate (rejects → DLQ envelopes, siblings survive)
→ dedup by event_id, within the poll and across polls (dedup.py)
→ resolve agent versions → one batch insert per table, each retried until
ClickHouse acks and never repeated once it has → DLQ sends → offset commit.
Committing only after the ClickHouse ack means a crash anywhere in the cycle
replays the poll on restart, which is safe for the tables: event_id is the
idempotency key and ReplacingMergeTree collapses the duplicates. It is not
safe for usage_minute's materialized views, which sum every inserted copy:
the cross-poll cache is in memory, so a replay after a restart or a
rebalance over-counts there. DLQ envelopes have no dedup key and are simply re-sent on replay (see
dlq.py).
"""

from __future__ import annotations

import asyncio
import logging
import signal
import sys
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from aiokafka import AIOKafkaConsumer, AIOKafkaProducer
from aiokafka.errors import CommitFailedError, MessageSizeTooLargeError
from clickhouse_connect.driver.client import Client

from hexgate_api.core.clickhouse import BatchItem, get_clickhouse, verify_all
from hexgate_api.core.db import engine
from hexgate_api.features.agent_runs.service import insert_agent_runs_batch
from hexgate_api.features.agent_runs.service import (
    verify_schema as verify_agent_runs_schema,
)
from hexgate_api.features.audit.service import (
    insert_ban_enforcements_batch,
    insert_decisions_batch,
)
from hexgate_api.features.audit.service import verify_schema as verify_audit_schema
from hexgate_api.features.llm_invocations.service import (
    insert_llm_invocations_batch,
)
from hexgate_api.features.llm_invocations.service import (
    verify_schema as verify_llm_schema,
)
from hexgate_api.features.llm_messages.service import insert_llm_messages_batch
from hexgate_api.features.llm_messages.service import (
    verify_schema as verify_messages_schema,
)
from hexgate_api.jobs.enricher import dlq
from hexgate_api.jobs.enricher.coerce import SpanRejected
from hexgate_api.jobs.enricher.decode import RecordDecodeError, decode_record
from hexgate_api.jobs.enricher.dedup import DedupKey, RecentEventIds
from hexgate_api.jobs.enricher.mapping import Event, map_span
from hexgate_api.jobs.enricher.resolver import resolve_versions
from hexgate_api.schemas import (
    AgentRunEvent,
    BanEnforcementEvent,
    DecisionEvent,
    LlmInvocationEvent,
    LlmMessageEvent,
)
from hexgate_api.settings import Settings

_log = logging.getLogger(__name__)

# A CH-outage retry longer than this evicts us from the consumer group and
# hands the partition to a replica that will hit the same outage. Generous
# beats the 5-minute default; an eviction would only add rebalance churn.
_MAX_POLL_INTERVAL_MS = 30 * 60 * 1000

_MAX_RECORD_BYTES = 8 * 1024 * 1024
"""Must be >= the raw and DLQ topics' ``max.message.bytes``
(platform/redpanda/init/create-topics.sh). aiokafka defaults both the consumer's
per-partition fetch and the producer's request size to 1 MiB.

The consumer side is load-bearing: a record the broker accepted but the fetch
limit rejects raises ``RecordTooLargeError`` and stalls that partition for good.
The producer side is headroom only — ``dlq.py`` caps an envelope well under even
the old 1 MiB default, so nothing it builds was ever at risk of being refused;
the two are set together so the DLQ path can never become the narrower one.
Raised with the topic and the Collector's producer limit — see
docs/internals/audit-pipeline.md §4.1/§4.2."""

# One entry per Event member: the table's batch insert. A mapped scope with no
# entry here would be committed and silently lost; test_consumer pins the
# registry to mapping.Event.
_SINKS: tuple[
    tuple[type[Event], Callable[[Client, Sequence[BatchItem[Any]]], None]], ...
] = (
    (DecisionEvent, insert_decisions_batch),
    (LlmInvocationEvent, insert_llm_invocations_batch),
    (BanEnforcementEvent, insert_ban_enforcements_batch),
    (LlmMessageEvent, insert_llm_messages_batch),
    (AgentRunEvent, insert_agent_runs_batch),
)


def _project_id(key: bytes | None) -> str | None:
    """The auth-derived project attribution, or None when it is unusable.

    A non-UTF-8 key can only come from a foreign producer (the Collector
    always keys with the project_id string) and is as unattributable as no
    key at all — both fall through to the missing_key parking path rather
    than crash the poll.
    """
    if not key:
        return None
    try:
        # Interned: the dedup cache holds one per entry, and tenants are few.
        return sys.intern(key.decode("utf-8"))
    except UnicodeDecodeError:
        return None


class TopicsMissing(Exception):
    """A required topic does not exist (auto-create is disabled)."""

    def __init__(self, missing: list[str]) -> None:
        super().__init__(
            f"missing Kafka topic(s) {', '.join(missing)} — run `make redpanda-topics`"
        )


class EnricherJob:
    """One consumer-group member. Instantiate once per process."""

    def __init__(
        self,
        settings: Settings,
        *,
        clickhouse_client: Client | None = None,
        consumer: Any | None = None,
        producer: Any | None = None,
        recent_event_ids: RecentEventIds | None = None,
    ) -> None:
        # Kafka clients are injectable so unit tests drive _process_poll with
        # fakes; production leaves them None and run() builds real ones.
        self._settings = settings
        self._clickhouse = clickhouse_client
        self._consumer = consumer
        self._producer = producer
        self._recent = (
            recent_event_ids if recent_event_ids is not None else RecentEventIds()
        )
        self._stop = asyncio.Event()

    def request_stop(self) -> None:
        self._stop.set()

    async def run(self) -> None:
        settings = self._settings
        # Fail fast on a stale ClickHouse volume — same guard the API runs at
        # startup, aggregated so a volume behind on two tables reports both in
        # one boot. Sync clickhouse-connect call, so off the loop like the
        # inserts below.
        self._clickhouse = self._clickhouse or get_clickhouse()
        await asyncio.to_thread(
            verify_all,
            self._clickhouse,
            (
                verify_audit_schema,
                verify_llm_schema,
                verify_messages_schema,
                verify_agent_runs_schema,
            ),
        )

        if self._consumer is None:
            self._consumer = AIOKafkaConsumer(
                settings.redpanda_raw_topic,
                bootstrap_servers=settings.redpanda_bootstrap_server,
                group_id=settings.enricher_consumer_group,
                # Offsets are the job's progress marker; committing them is
                # the last step of a cycle, never automatic.
                enable_auto_commit=False,
                auto_offset_reset="earliest",
                max_poll_interval_ms=_MAX_POLL_INTERVAL_MS,
                max_partition_fetch_bytes=_MAX_RECORD_BYTES,
            )
        if self._producer is None:
            self._producer = AIOKafkaProducer(
                bootstrap_servers=settings.redpanda_bootstrap_server,
                acks="all",
                max_request_size=_MAX_RECORD_BYTES,
            )
        # Both starts live inside the try: the consumer joins the group on
        # start(), so a producer that then fails to connect must still leave
        # the group cleanly instead of holding its partitions until the
        # session times out. stop() on a never-started client is a no-op.
        try:
            await self._consumer.start()
            await self._producer.start()
            # Auto-create is disabled cluster-wide, so a missing topic is an
            # operator error worth an actionable exit, not a silent hang.
            existing = await self._consumer.topics()
            missing = [
                topic
                for topic in (settings.redpanda_raw_topic, settings.redpanda_dlq_topic)
                if topic not in existing
            ]
            if missing:
                raise TopicsMissing(missing)

            # Deliberately registered only now: the handler just flags an
            # Event that the poll loop and retry loop check, and nothing in
            # the connects above does. Installed earlier, a SIGTERM during a
            # start() stuck on a coordinator-less broker would be swallowed
            # and the process would wait for SIGKILL; with the default
            # disposition it dies at once (unclean, but it dies).
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGTERM, signal.SIGINT):
                loop.add_signal_handler(sig, self._stop.set)

            _log.info(
                "enricher consuming %s (group %s) → ClickHouse",
                settings.redpanda_raw_topic,
                settings.enricher_consumer_group,
            )
            while not self._stop.is_set():
                batches = await self._consumer.getmany(
                    timeout_ms=settings.enricher_poll_timeout_ms,
                    max_records=settings.enricher_max_poll_records,
                )
                records = [record for part in batches.values() for record in part]
                if records:
                    await self._process_poll(records)
        finally:
            await self._consumer.stop()
            await self._producer.stop()
            await engine.dispose()

    async def _retry_until_acked(
        self, attempt: Callable[[], Awaitable[None]], what: str
    ) -> bool:
        """Run ``attempt`` until it succeeds; False if a stop arrived first.

        A False return means the caller must not commit: the poll replays
        after restart. A healthy in-flight attempt is never abandoned — the
        stop check lives in the failure branch, not at the loop top. Initial
        backoff never exceeds the cap, so tests (and operators) can shrink
        the whole retry cadence with one setting.
        """
        cap = self._settings.enricher_insert_max_backoff_s
        backoff = min(1.0, cap)
        while True:
            try:
                await attempt()
                return True
            except Exception:
                if self._stop.is_set():
                    return False
                _log.exception("%s failed; retrying in %.0fs", what, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, cap)

    async def _process_poll(self, records: list[Any]) -> None:
        """One full cycle over one poll's records. See the module docstring
        for the ordering contract."""
        events: list[tuple[Event, str]] = []  # (event, project_id)
        # A produce retry whose first attempt landed puts the same span on the
        # topic twice, often adjacent and so inside one poll. ClickHouse only
        # collapses such a pair at insert time when both fall in the same
        # block, so the batch functions ask the caller to dedup by event_id
        # first (see insert_decisions_batch). First copy wins. Scoped by
        # project: event_id is client-set, project_id is auth-derived, and the
        # tables' own identity is (project_id, ..., event_id) — one tenant
        # reusing another's id must never suppress the other's event. Scoped
        # by event type too: each type has its own table. The
        # cross-poll cache extends this check past the poll (see dedup.py).
        fresh: dict[DedupKey, int] = {}  # key → record timestamp ms
        dlq_messages: list[tuple[bytes | None, bytes]] = []  # (key, envelope)
        for record in records:
            project_id = _project_id(record.key)
            # Decode before looking at the key: a keyless record is usually a
            # valid request that lost its auth attribution upstream, and only
            # a decoded span can be redacted before it is parked.
            try:
                decoded = decode_record(record.value)
            except RecordDecodeError as exc:
                dlq_messages.append(
                    (
                        record.key,
                        dlq.record_envelope(
                            error=f"undecodable OTLP payload: {exc}",
                            error_class="decode",
                            project_id=project_id,
                            topic=record.topic,
                            partition=record.partition,
                            offset=record.offset,
                            # None decodes to nothing worth carrying; b"" keeps
                            # the envelope shape (and b64encode) total.
                            raw_value=record.value or b"",
                        ),
                    )
                )
                continue
            if project_id is None:
                # No auth-derived project attribution → unattributable, park
                # every span (redacted) rather than the raw record.
                for scope_name, span, _resource_attrs in decoded:
                    dlq_messages.append(
                        (
                            None,
                            dlq.span_envelope(
                                error="record has no project_id key",
                                error_class="missing_key",
                                scope=scope_name,
                                project_id="",
                                topic=record.topic,
                                partition=record.partition,
                                offset=record.offset,
                                span=span,
                            ),
                        )
                    )
                continue
            for scope_name, span, resource_attrs in decoded:
                try:
                    event = map_span(scope_name, span, resource_attrs)
                except SpanRejected as rejected:
                    # One bad span never rejects its siblings.
                    dlq_messages.append(
                        (
                            record.key,
                            dlq.span_envelope(
                                error=rejected.error,
                                error_class=rejected.error_class,
                                scope=rejected.scope,
                                project_id=project_id,
                                topic=record.topic,
                                partition=record.partition,
                                offset=record.offset,
                                span=span,
                            ),
                        )
                    )
                    continue
                key = (project_id, type(event), event.event_id.int)
                if key in fresh or key in self._recent:
                    continue
                fresh[key] = record.timestamp
                events.append((event, project_id))

        # Postgres is infra exactly like ClickHouse and the DLQ below: a
        # connection failure or exhausted pool halts this partition with
        # backoff instead of escaping run() into a restart loop.
        pairs = {(project_id, event.agent_name) for event, project_id in events}
        versions: dict[tuple[str, str], str] = {}

        async def _resolve() -> None:
            nonlocal versions
            versions = await resolve_versions(pairs)

        if not await self._retry_until_acked(_resolve, "agent version resolve"):
            return
        batches: dict[type[Event], list[BatchItem[Any]]] = {
            event_type: [] for event_type, _insert in _SINKS
        }
        for event, pid in events:
            batches[type(event)].append(
                BatchItem(
                    event,
                    project_id=pid,
                    agent_version_id=versions[(pid, event.agent_name)],
                )
            )
        acked: set[type[Event]] = set()

        # Retry until every table has acked. Only infra failures can land here
        # (bad input was already diverted to the DLQ above), so halting this
        # partition is correct: committing would drop data. A table that has
        # acked is never re-inserted: ReplacingMergeTree would forgive the
        # duplicate, but usage_minute's views would sum it twice. A table whose
        # insert failed partway is re-inserted whole, so its landed blocks are
        # over-counted (accepted, docs/internals/audit-pipeline.md §9).
        async def _insert_all() -> None:
            for event_type, insert in _SINKS:
                if event_type in acked:
                    continue
                await asyncio.to_thread(insert, self._clickhouse, batches[event_type])
                acked.add(event_type)

        if not await self._retry_until_acked(_insert_all, "ClickHouse insert"):
            return
        # Only once the rows exist: a poll that stops before its insert acks
        # replays on restart and must not find its own ids already "seen".
        self._recent.remember(fresh.items())

        # Same posture for the DLQ: an envelope that never lands would be lost
        # for good once the offset commits, so a send failure halts here too.
        # Per message, so a mid-list failure re-sends only what is left.
        for key, envelope in dlq_messages:

            async def _send(
                key: bytes | None = key, envelope: bytes = envelope
            ) -> None:
                try:
                    await self._producer.send_and_wait(
                        self._settings.redpanda_dlq_topic, envelope, key=key
                    )
                except MessageSizeTooLargeError:
                    # Client-side and permanent — no retry can ever land it,
                    # and blocking the partition over a diagnostic envelope
                    # inverts the DLQ's purpose. Backstop only: dlq.py caps
                    # envelopes well under the producer limit.
                    _log.error(
                        "DLQ envelope over the producer size limit (%d bytes); "
                        "dropped — the source record still holds the original",
                        len(envelope),
                    )

            if not await self._retry_until_acked(_send, "DLQ send"):
                return

        try:
            await self._consumer.commit()
        except CommitFailedError:
            # A rebalance took our partitions mid-cycle. Drop this poll — the
            # new owner replays it. ReplacingMergeTree absorbs the table rows,
            # but the new owner's dedup cache is empty, so usage_minute counts
            # the poll again (accepted, see dedup.py). DLQ consumers must
            # tolerate the duplicate envelopes.
            _log.warning("offset commit failed after a rebalance; poll will replay")
