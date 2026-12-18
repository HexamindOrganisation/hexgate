-- Applied BY HAND or by `make platform-migrate`, which replays this directory
-- in filename order. init/ only executes on an empty volume, so every
-- environment that already has a policy_decision table needs this run against it.
--
-- ORDERING: apply this BEFORE deploying the API that references the columns.
-- Skipping it fails the same way 0001 and 0002 describe: insert_decision names
-- halted_by and guard_position in column_names, so ClickHouse rejects the row,
-- and _LIST_COLUMNS selects them, so GET /v1/audit/decisions fails too.
-- The ALTER is additive and back-compatible — a running old API never
-- references the new columns — so it can be applied arbitrarily early.
--
-- Metadata-only on MergeTree: no part rewrite, no downtime, idempotent.
-- Pre-existing rows read back as '', which is truthful: no SDK before this
-- migration recorded which guard halted a call.
--
-- ADD COLUMN without AFTER appends physically, matching schema.sql's order —
-- see that file's comment on why order matching matters.

ALTER TABLE hexgate_audit.policy_decision
    ADD COLUMN IF NOT EXISTS halted_by LowCardinality(String) DEFAULT ''
    COMMENT 'Label of the guard that halted the call; empty when no guard did',
    ADD COLUMN IF NOT EXISTS guard_position LowCardinality(String) DEFAULT ''
    COMMENT 'before_tool or after_tool; empty when no guard halted the call';
