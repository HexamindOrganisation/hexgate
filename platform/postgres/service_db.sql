-- A service's own database and login, kept apart from the main `hexgate`
-- database: the policy assistant's (hexgate_assistant) and the SSO sign-in
-- service's (hexgate_auth, which holds the IdP client secrets and the
-- hand-off signing keys). Run as the `hexgate` superuser with the service's
-- name, on every deploy of a stack (the `<service>-db-init` services in
-- docker-compose.deploy.yml, and `make <service>-db-init` locally), so every
-- statement is safe to repeat:
--   psql -v ON_ERROR_STOP=1 -v service=auth -f service_db.sql
--
-- Not an init script: the deployed stages already have a Postgres volume, and
-- /docker-entrypoint-initdb.d runs only on an empty one, so the database would
-- never be created there.
--
-- The password comes from the environment (psql's \getenv), as
-- HEXGATE_<SERVICE>_POSTGRES_PASSWORD, not from the command line, where `ps`
-- would show it.

\if :{?service}
\else
  DO $$ BEGIN RAISE EXCEPTION 'run with -v service=<assistant|auth>'; END $$;
\endif
-- One run at a time across services: `compose up` restarts every one-shot
-- together, and two concurrent `REVOKE CONNECT ON DATABASE hexgate` fail one
-- of them with "tuple concurrently updated". Session-level, released when
-- psql disconnects.
SELECT pg_advisory_lock(hashtext('hexgate service_db.sql')) AS locked \gset
SELECT 'hexgate_' || :'service' AS login,
       'HEXGATE_' || upper(:'service') || '_POSTGRES_PASSWORD' AS password_var \gset

\getenv password :password_var
\if :{?password}
  SELECT :'password' <> '' AS has_password \gset
\else
  \set has_password false
\endif
-- Postgres would store an empty password as none, and the login would fail
-- later with a less useful error. With ON_ERROR_STOP this exits nonzero.
\if :has_password
\else
  SELECT format('DO $$ BEGIN RAISE EXCEPTION %L; END $$', :'password_var' || ' is not set') \gexec
\endif

-- The login: created once, its password set on every run, so a new value in
-- the secret takes effect on the next start. No superuser, no CREATEDB, no
-- CREATEROLE (the CREATE ROLE defaults).
SELECT format('CREATE ROLE %I LOGIN', :'login')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'login')
\gexec
ALTER ROLE :"login" WITH LOGIN PASSWORD :'password';

-- CREATE DATABASE cannot run in a transaction or a DO block, hence \gexec.
-- Owned by the login, which then creates its own tables at startup.
SELECT format('CREATE DATABASE %I OWNER %I', :'login', :'login')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'login')
\gexec

-- PUBLIC may connect to every database by default; after this, the service's
-- login cannot open `hexgate`, nor another service's database. The owners
-- keep CONNECT (`hexgate` is also a superuser).
REVOKE CONNECT ON DATABASE hexgate FROM PUBLIC;
REVOKE CONNECT ON DATABASE :"login" FROM PUBLIC;
