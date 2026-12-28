-- Adds the counter that ends a user's sessions. Each session cookie carries
-- the value it was issued under, and is refused once the row's differs. The
-- SSO exchange raises it when it links an existing account to a new identity, so
-- whoever registered the address before its owner arrived is signed out.
--
-- Same conventions as 0002: guarded, idempotent. Apply BEFORE deploying the
-- code that reads it: every route that loads a user (all signed-in routes)
-- fails with UndefinedColumn without it.
--
-- Safe to run early: the old code never selects the column, and the DEFAULT
-- fills the users it inserts. A cookie from the old code carries no value and
-- counts as 0, so no live session ends. NOT NULL with a constant DEFAULT does
-- not rewrite the table (Postgres 11+).
DO $$
BEGIN
  IF to_regclass('"user"') IS NULL THEN
    RAISE NOTICE 'user absent -- create_all builds it complete; skipping';
    RETURN;
  END IF;
  ALTER TABLE "user" ADD COLUMN IF NOT EXISTS session_epoch integer
    NOT NULL DEFAULT 0;
END $$;
