#!/usr/bin/env bash
# Checks which deploy services receive which secrets, by rendering
# platform/docker-compose.deploy.yml with marker values (`docker compose
# config`: parse and interpolate only, nothing runs):
#   1. The policy assistant's secrets (.env.<stage>.assistant) reach the
#      assistant and assistant-db-init and no other service. The api, api-init
#      and enricher load all of .env.<stage> through env_file, which is why
#      those secrets live in a second file.
#   2. The assistant receives exactly its own environment (an allowlist of
#      keys), no env_file and no volume, so no secret of .env.<stage> and no
#      signing key reaches it.
#   3. The auth service's two secrets (.env.<stage>.auth) reach only auth
#      (and auth-db-init, for its database password); auth receives exactly
#      its own environment, no secret of .env.<stage> but its internal token,
#      no volume; and the deploy compose never names the dev-only
#      HEXGATE_AUTH_DEV_TRUSTED_ORIGINS.
#   4. The deploy targets that start or change containers, and
#      platform-env-pull, refuse a .env.<stage> that holds one of the
#      assistant's or auth's secrets (env-split-check.sh); down and logs do not.
#      Compose cannot tell where an interpolated value came from, so that is
#      checked on the file.
# Needs docker compose and jq; without them the check is skipped with a
# notice, unless HEXGATE_COMPOSE_CHECK_REQUIRED is set (the CI job sets it).
set -euo pipefail

if ! docker compose version >/dev/null 2>&1 || ! command -v jq >/dev/null; then
    if [[ -n "${HEXGATE_COMPOSE_CHECK_REQUIRED:-}" ]]; then
        echo "docker compose or jq not found, and HEXGATE_COMPOSE_CHECK_REQUIRED is set" >&2
        exit 1
    fi
    echo "docker compose or jq not found, skipping compose-check (CI runs it)"
    exit 0
fi

here="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# The services' env_file is .env.${HEXGATE_ENV}, next to the compose file, so
# the compose is rendered from a copy beside the marker files.
cp "$here/docker-compose.deploy.yml" "$tmp/"
# The ports and the URL only satisfy the compose's `:?` guards.
cat >"$tmp/.env.check" <<'EOF'
HEXGATE_ENV=check
HEXGATE_HTTP_PORT=7900
HEXGATE_OTLP_PORT=7901
HEXGATE_MCP_PORT=7902
HEXGATE_ASSISTANT_PORT=7903
HEXGATE_AUTH_PORT=7904
HEXGATE_PUBLIC_URL=https://check.invalid
HEXGATE_POSTGRES_PASSWORD=main-secret-marker
HEXGATE_CLICKHOUSE_PASSWORD=main-secret-marker
HEXGATE_AUTH_INTERNAL_TOKEN=auth-token-marker
EOF
cat >"$tmp/.env.check.assistant" <<'EOF'
HEXGATE_ASSISTANT_POSTGRES_PASSWORD=assistant-secret-marker
HEXGATE_ASSISTANT_MODEL=assistant-secret-marker
HEXGATE_ASSISTANT_OPENROUTER_KEY=assistant-secret-marker
EOF
cat >"$tmp/.env.check.auth" <<'EOF'
HEXGATE_AUTH_POSTGRES_PASSWORD=auth-db-marker
HEXGATE_AUTH_SECRET=auth-secret-marker
EOF
# Compose prefers the shell's own variables to --env-file, so a key exported
# here would replace its marker; unset each key the marker files set.
# shellcheck disable=SC2046
unset $(cut -d= -f1 "$tmp/.env.check" "$tmp/.env.check.assistant" "$tmp/.env.check.auth")
docker compose -p check --env-file "$tmp/.env.check" --env-file "$tmp/.env.check.assistant" \
    --env-file "$tmp/.env.check.auth" \
    -f "$tmp/docker-compose.deploy.yml" config --format json >"$tmp/config.json"

# Services whose definition (environment, labels, command, build args...)
# contains marker $1.
holders() {
    jq -r --arg m "$1" '.services | to_entries[]
        | select(.value | tostring | contains($m))
        | .key' "$tmp/config.json" | sort | paste -sd, -
}

fail=0
assistant_holders="$(holders assistant-secret-marker)"
if [[ "$assistant_holders" != "assistant,assistant-db-init" ]]; then
    echo "the assistant's secrets reach '$assistant_holders' (want: assistant,assistant-db-init)" >&2
    fail=1
fi
# auth's two secrets (.env.<stage>.auth): its database password reaches auth
# and auth-db-init, Better Auth's secret auth alone.
for want in auth-db-marker:auth,auth-db-init auth-secret-marker:auth; do
    got="$(holders "${want%%:*}")"
    if [[ "$got" != "${want#*:}" ]]; then
        echo "${want%%:*} reaches '$got' (want: ${want#*:})" >&2
        fail=1
    fi
done

# A service with no env_file: its whole environment, by name, no secret of
# .env.<stage> but its own, and no volume. A key added to the service has to
# be added to its list, which is the point: each one is a decision about what
# the service may hold. (No env_file check as such: `config` merges an
# env_file into `environment`, which the list pins.)
isolated() {
    local svc="$1" want="$2" got
    got="$(jq -r --arg s "$svc" '.services[$s].environment // {} | keys | join(",")' "$tmp/config.json")"
    if [[ "$got" != "$want" ]]; then
        echo "$svc's environment is '$got' (want: '$want')" >&2
        fail=1
    fi
    if [[ ",$(holders main-secret-marker)," == *,"$svc",* ]]; then
        echo "$svc receives a secret of .env.<stage> that is not its own" >&2
        fail=1
    fi
    if [[ "$(jq -r --arg s "$svc" '.services[$s].volumes // empty | length' "$tmp/config.json")" != "" ]]; then
        echo "$svc has volumes; it must have none" >&2
        fail=1
    fi
}

# Each <service>:<KEY>=<value> holds: the value reaches the key that reads it,
# which proves a key is passed through, not only that none leaks.
receives() {
    local pair svc kv got
    for pair in "$@"; do
        svc="${pair%%:*}" kv="${pair#*:}"
        got="$(jq -r --arg s "$svc" --arg k "${kv%%=*}" '.services[$s].environment[$k] // ""' "$tmp/config.json")"
        if [[ "$got" != "${kv#*=}" ]]; then
            echo "$svc's ${kv%%=*} is '$got' (want: '${kv#*=}')" >&2
            fail=1
        fi
    done
}

isolated assistant "FORWARDED_ALLOW_IPS,HEXGATE_ASSISTANT_API_URL,HEXGATE_ASSISTANT_MCP_URL,\
HEXGATE_ASSISTANT_MODEL,HEXGATE_ASSISTANT_OPENROUTER_KEY,HEXGATE_ASSISTANT_POSTGRES_HOST,\
HEXGATE_ASSISTANT_POSTGRES_PASSWORD,HEXGATE_ASSISTANT_POSTGRES_PORT,\
HEXGATE_ASSISTANT_RESOURCE_URL,HEXGATE_MCP_RESOURCE_URL,HEXGATE_PUBLIC_URL"
receives assistant:HEXGATE_ASSISTANT_POSTGRES_PASSWORD=assistant-secret-marker \
    assistant:HEXGATE_ASSISTANT_MODEL=assistant-secret-marker assistant:HEXGATE_ASSISTANT_OPENROUTER_KEY=assistant-secret-marker

# auth's internal token stays in .env.<stage>, where the api's env_file reads
# it (pinning it on the api here would prove nothing); the api gets the same
# issuer, which it pins as the hand-off's `iss`.
isolated auth "HEXGATE_AUTH_DATABASE_URL,HEXGATE_AUTH_INTERNAL_TOKEN,HEXGATE_AUTH_ISSUER,HEXGATE_AUTH_SECRET,PGPASSWORD"
receives auth:PGPASSWORD=auth-db-marker auth:HEXGATE_AUTH_SECRET=auth-secret-marker \
    auth:HEXGATE_AUTH_INTERNAL_TOKEN=auth-token-marker \
    auth:HEXGATE_AUTH_ISSUER=https://check.invalid/api/auth api:HEXGATE_AUTH_ISSUER=https://check.invalid/api/auth \
    auth:HEXGATE_AUTH_DATABASE_URL=postgres://hexgate_auth@postgres:5432/hexgate_auth \
    api:HEXGATE_AUTH_INTERNAL_URL=http://auth:3000

# The dev-only trusted origins knob skips Better Auth's SSRF guard; no
# deployed service may carry it, set or not.
if grep -q HEXGATE_AUTH_DEV_TRUSTED_ORIGINS "$here/docker-compose.deploy.yml"; then
    echo "docker-compose.deploy.yml names HEXGATE_AUTH_DEV_TRUSTED_ORIGINS, which is for local development only" >&2
    fail=1
fi

# The guard against an assistant secret in the main file: it passes the
# marker file, refuses it with a secret added, and the deploy targets run it.
split_check="$here/scripts/env-split-check.sh"
if ! bash "$split_check" "$tmp/.env.check" 2>/dev/null; then
    echo "env-split-check.sh refuses a main file with no assistant or auth secret" >&2
    fail=1
fi
for line in HEXGATE_ASSISTANT_POSTGRES_PASSWORD=m HEXGATE_ASSISTANT_MODEL=m HEXGATE_ASSISTANT_OPENROUTER_KEY=m \
        "HEXGATE_ASSISTANT_OPENROUTER_KEY = m" "HEXGATE_ASSISTANT_OPENROUTER_KEY: m" "  export HEXGATE_ASSISTANT_MODEL=m" \
        HEXGATE_AUTH_POSTGRES_PASSWORD=m HEXGATE_AUTH_SECRET=m "export HEXGATE_AUTH_SECRET: m"; do
    { cat "$tmp/.env.check"; echo "$line"; } >"$tmp/.env.leak"
    if bash "$split_check" "$tmp/.env.leak" 2>/dev/null; then
        echo "env-split-check.sh accepts a main file holding '$line'" >&2
        fail=1
    fi
done
# Which targets run it: every one that starts or changes containers, and the
# pull; never down or logs, which must work during an incident.
# Prints yes or no, and fails when make prints no recipe for the target (a
# renamed target, or one left behind only as .PHONY), so the "must not" half
# cannot pass by default.
runs_guard() {
    # Captured first: `grep -q` exiting early would SIGPIPE make under pipefail.
    local recipe
    recipe="$(make -s -n -C "$here/.." "$1" STAGE=staging FILE=x)" || return 1
    grep -q 'docker compose\|env-secret.sh' <<<"$recipe" || return 1
    if grep -qF 'platform/scripts/env-split-check.sh platform/.env.staging' <<<"$recipe"; then
        echo yes
    else
        echo no
    fi
}
for target in platform-stop-writers platform-migrate platform-backfill platform-up platform-env-pull \
        platform-down platform-logs; do
    case "$target" in platform-down | platform-logs) want=no ;; *) want=yes ;; esac
    if ! got="$(runs_guard "$target")"; then
        echo "make -n $target failed" >&2
        fail=1
    elif [[ "$got" != "$want" ]]; then
        echo "make $target runs env-split-check.sh: $got (want: $want)" >&2
        fail=1
    fi
done

(( fail == 0 )) || exit 1
echo "compose: the assistant's and auth's secrets reach only their own services, both hold only their allowlists, and the deploy targets refuse their secrets in .env.<stage>"
