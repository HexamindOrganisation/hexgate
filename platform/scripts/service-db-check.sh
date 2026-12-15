#!/usr/bin/env bash
# Runs platform/postgres/service_db.sql for a service with its own login and
# database (assistant or auth) against a Postgres the caller names with the
# libpq variables (PGHOST, PGPORT, PGUSER as a superuser, PGPASSWORD,
# PGDATABASE=hexgate) and checks what it promises:
#   1. It runs twice without error (it runs on every `up`).
#   2. The login connects to hexgate_<service> with its password, and only
#      with it (a trust rule would let a wrong one in).
#   3. The login creates a table there: it owns the database, which on
#      Postgres 15+ is what grants CREATE on its public schema.
#   4. The login is refused on hexgate.
#   5. It refuses to run with an empty password.
# psql runs from the postgres:16 image (the script needs psql 15+ for
# \getenv), on the host network, so PGHOST must not be a loopback address
# that the server trusts without a password. CI's platform-api-postgres job
# runs it.
#   service-db-check.sh {assistant|auth}
set -euo pipefail

service="${1:?usage: service-db-check.sh assistant|auth}"
case "$service" in assistant | auth) ;; *) echo "unknown service '$service'" >&2; exit 1 ;; esac
login="hexgate_$service"
password_var="HEXGATE_$(tr '[:lower:]' '[:upper:]' <<<"$service")_POSTGRES_PASSWORD"
: "${PGHOST:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${PGDATABASE:?}"
export PGPORT="${PGPORT:-5432}"
pw="$service-db-check-$$"
export "$password_var=$pw"
sql_dir="$(cd "$(dirname "$0")/../postgres" && pwd)"

psql_() {
    docker run --rm -i --network host \
        -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE \
        -e "$password_var" \
        -v "$sql_dir:/sql:ro" postgres:16 psql -X -q -v ON_ERROR_STOP=1 "$@"
}

fail() { echo "$*" >&2; exit 1; }

# As the service's login: password $1, database $2, SQL $3.
as_service() {
    PGUSER="$login" PGPASSWORD="$1" PGDATABASE="$2" psql_ -c "$3"
}

# Refused without a password, before anything is written.
(export "$password_var="; psql_ -v service="$service" -f /sql/service_db.sql) 2>/dev/null \
    && fail "service_db.sql ran with an empty $password_var"
for _ in 1 2; do psql_ -v service="$service" -f /sql/service_db.sql; done
echo "service_db.sql ran twice for $service"

as_service "$pw" "$login" 'CREATE TABLE service_db_check (x int); DROP TABLE service_db_check;'
echo "the login connects to $login and creates a table there"

as_service wrong-password "$login" 'SELECT 1' 2>/dev/null \
    && fail "the login connected with a wrong password: the check is not testing passwords"

out="$(as_service "$pw" hexgate 'SELECT 1' 2>&1)" && fail "the login opened hexgate"
grep -q 'permission denied for database "hexgate"' <<<"$out" \
    || fail "the login failed on hexgate for another reason: $out"
echo "the login is refused on hexgate"
