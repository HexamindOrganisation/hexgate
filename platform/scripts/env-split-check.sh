#!/usr/bin/env bash
# Refuses a stage's main env file that holds one of the policy assistant's or
# the auth service's secrets. The api, api-init and enricher load all of
# .env.<stage> (env_file), so such a key reaches all three while its own
# service keeps working, and nothing else would say so. Those keys belong in
# .env.<stage>.assistant (the /hexgate/<stage>-assistant secret) and
# .env.<stage>.auth (the /hexgate/<stage>-auth secret).
# HEXGATE_ASSISTANT_PORT, HEXGATE_ASSISTANT_ENABLED, HEXGATE_AUTH_PORT and
# HEXGATE_AUTH_INTERNAL_TOKEN (which the api needs) are not split and stay in
# the main file.
#   env-split-check.sh <main env file>
set -euo pipefail

file="${1:?usage: env-split-check.sh <main env file>}"
[[ -r "$file" ]] || { echo "env-split-check: cannot read $file" >&2; exit 1; }
# Every spelling compose's env-file parser accepts: `KEY=v`, `KEY = v`,
# `KEY: v`, with or without a leading `export`.
# refuse <service> <secret name> <key regex>
refuse() {
    local keys
    if keys="$(grep -oE "^[[:space:]]*(export[[:space:]]+)?($3)[[:space:]]*[=:]" "$file")"; then
        echo "$file holds the $1's secrets:" $(sed -E 's/^[[:space:]]*(export[[:space:]]+)?//; s/[[:space:]]*[=:]$//' <<<"$keys") >&2
        echo "move them to the /hexgate/<stage>-$2 secret, remove them from /hexgate/<stage>, then make platform-env-pull STAGE=<stage>" >&2
        return 1
    fi
}
status=0
refuse assistant assistant 'HEXGATE_ASSISTANT_(POSTGRES_PASSWORD|MODEL|OPENROUTER_KEY)' || status=1
refuse "auth service" auth 'HEXGATE_AUTH_(POSTGRES_PASSWORD|SECRET)' || status=1
exit "$status"
