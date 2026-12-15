#!/usr/bin/env bash
# Runs platform/postgres/service_db.sql for each service named (assistant,
# auth: a service with its own login and database) against a Postgres the
# caller names with the libpq variables (PGHOST, PGPORT, PGUSER as a
# superuser, PGPASSWORD, PGDATABASE=hexgate) and checks what it promises:
#   1. It runs twice without error (it runs on every `up`).
#   2. The login connects to hexgate_<service> with its password, and only
#      with it (a trust rule would let a wrong one in).
#   3. The login creates a table there: it owns the database, which on
#      Postgres 15+ is what grants CREATE on its public schema.
#   4. The login is refused on hexgate.
#   5. It refuses to run with an empty password.
#   6. With two services or more: the services' runs started together, as
#      `compose up` starts their one-shots, all succeed, 30 rounds in a row.
#      Without the script's advisory lock a few fail with "tuple concurrently
#      updated".
# psql runs from the postgres:16 image (the script needs psql 15+ for
# \getenv), on the host network, so PGHOST must not be a loopback address
# that the server trusts without a password. CI's platform-api-postgres job
# runs it.
#   service-db-check.sh assistant auth
set -euo pipefail

(( $# )) || { echo "usage: service-db-check.sh <assistant|auth>..." >&2; exit 1; }
for service in "$@"; do
    case "$service" in assistant | auth) ;; *) echo "unknown service '$service'" >&2; exit 1 ;; esac
done
: "${PGHOST:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${PGDATABASE:?}"
export PGPORT="${PGPORT:-5432}"
sql_dir="$(cd "$(dirname "$0")/../postgres" && pwd)"

password_var() { echo "HEXGATE_$(tr '[:lower:]' '[:upper:]' <<<"$1")_POSTGRES_PASSWORD"; }
# Each service's password, exported under its own variable.
for service in "$@"; do export "$(password_var "$service")=$service-db-check-$$"; done

# A command in a postgres:16 container that can reach the server.
in_pg() {
    docker run --rm -i --network host \
        -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE \
        -e HEXGATE_ASSISTANT_POSTGRES_PASSWORD -e HEXGATE_AUTH_POSTGRES_PASSWORD \
        -v "$sql_dir:/sql:ro" postgres:16 "$@"
}
psql_sql() { in_pg psql -X -q -v ON_ERROR_STOP=1 "$@"; }

fail() { echo "$*" >&2; exit 1; }

check_service() {
    local service="$1" login="hexgate_$1" var pw
    var="$(password_var "$service")"
    pw="${!var}"
    # As the service's login (dynamic scope): password $1, database $2, SQL $3.
    as_service() { PGUSER="$login" PGPASSWORD="$1" PGDATABASE="$2" psql_sql -c "$3"; }

    # Refused without a password, before anything is written.
    (export "$var="; psql_sql -v service="$service" -f /sql/service_db.sql) 2>/dev/null \
        && fail "service_db.sql ran with an empty $var"
    for _ in 1 2; do psql_sql -v service="$service" -f /sql/service_db.sql; done
    echo "service_db.sql ran twice for $service"

    as_service "$pw" "$login" 'CREATE TABLE service_db_check (x int); DROP TABLE service_db_check;'
    echo "the login connects to $login and creates a table there"

    as_service wrong-password "$login" 'SELECT 1' 2>/dev/null \
        && fail "the login connected with a wrong password: the check is not testing passwords"

    local out
    out="$(as_service "$pw" hexgate 'SELECT 1' 2>&1)" && fail "the login opened hexgate"
    grep -q 'permission denied for database "hexgate"' <<<"$out" \
        || fail "the login failed on hexgate for another reason: $out"
    echo "the login is refused on hexgate"
}

for service in "$@"; do check_service "$service"; done

if (( $# > 1 )); then
    # One container, so the runs start within milliseconds of each other.
    in_pg bash -c '
        fails=0
        for _ in $(seq 30); do
            pids=()
            for service in "$@"; do
                psql -X -q -v ON_ERROR_STOP=1 -v service="$service" -f /sql/service_db.sql 2>&1 & pids+=($!)
            done
            for pid in "${pids[@]}"; do wait "$pid" || fails=$((fails + 1)); done
        done
        exit "$fails"' _ "$@" \
        || fail "service_db.sql failed when $* ran together (exit = failed runs)"
    echo "service_db.sql ran for $* together, 30 rounds, no failure"
fi
