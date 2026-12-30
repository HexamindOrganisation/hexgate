#!/usr/bin/env bash
# Checks the nginx files the box includes, before the box does:
#   1. `nginx -t` on each stage's file, included from a stub server block
#      shaped like the box's (a catch-all `location /` to the api), with the
#      stage's zones file at http level, so a typo, a location that clashes
#      with the catch-all or a zone that is not declared fails here, not on
#      reload.
#   2. No file names the other stage's ports (70xx prod, 72xx staging) or
#      zones (`_prod`, `_staging`), so a copy left on the other stage fails,
#      and each staging file carries the same directives as prod's, ports and
#      zone names aside, so a route added to one stage only fails too.
#   3. One `nginx -t` shaped like the box: both stages' zones and server
#      files in one http context, through the box's own wildcard includes, so
#      a zone name the two stages share, or a file the server wildcard would
#      pull in at the wrong level, fails here too.
#   4. Every location proxies to the port its route table names (api x000,
#      collector x001, MCP server x002, assistant x003, auth x004), or is
#      one of the deny locations, and /v1/traces has a
#      body cap equal to the collector's own max_request_body_size: if the
#      proxy allows less, large exports get a 413 from nginx; if more, nginx
#      buffers bodies the collector then refuses.
#   5. /v1/assistant/ is limited by zone hexgate_assistant_<stage>, and neither buffers nor
#      cuts a stream at nginx's 60 s default read timeout.
#   6. The include sets no header at all: headers belong in the box's server
#      block, and a location that sets any `proxy_set_header` inherits none of
#      the server's (Host, X-Forwarded-Proto, the WebSocket pair), which then
#      vanish with no error.
#   7. /api/auth/ is deny-by-default (a location that only returns 404), and
#      every SSO route carries its zone: Better Auth's limiter is off and the
#      api has none.
#   8. Live: prod's include behind a running nginx with stub upstreams. The
#      allowlisted /api/auth/ paths reach auth, a SAML answer over the
#      other paths' 64k body cap included; every other /api/auth/
#      path, `..` and `%2e%2e` included, is a 404 for GET, HEAD and POST;
#      /internal/ never reaches auth. Needs curl and the free ports 17900,
#      17904 and 17980.
# Needs `nginx` on PATH; without it the check is skipped with a notice, unless
# NGINX_CHECK_REQUIRED is set (the CI job sets it, so a broken install step
# fails instead of passing). Writes nothing outside a temp directory.
set -euo pipefail

if ! command -v nginx >/dev/null; then
    if [[ -n "${NGINX_CHECK_REQUIRED:-}" ]]; then
        echo "nginx not found, and NGINX_CHECK_REQUIRED is set" >&2
        exit 1
    fi
    echo "nginx not found, skipping nginx-check (CI runs it)"
    exit 0
fi

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# The top of a stub config named $1: pid, log and temp paths under the temp
# dir, so the check does not depend on the runner's own nginx directories.
stub_head() {
    cat <<EOF
pid "$tmp/$1.pid";
error_log "$tmp/$1-error.log";
events {}
http {
    access_log off;
    client_body_temp_path "$tmp/body";
    proxy_temp_path "$tmp/proxy";
    fastcgi_temp_path "$tmp/fastcgi";
    uwsgi_temp_path "$tmp/uwsgi";
    scgi_temp_path "$tmp/scgi";
EOF
}

check_stage() {
    local stage="$1" api_port="$2"
    local conf="$tmp/$stage.conf"
    cat >"$conf" <<EOF
$(stub_head "$stage")
    include "$here/hexgate-zones-$stage.conf";
    server {
        listen 127.0.0.1:8080;
        server_name $stage.hexgate.test;
        # The exact path, not the box's wildcard form: here a missing file
        # must fail the check rather than include nothing.
        include "$here/hexgate-$stage.conf";
        location / {
            proxy_pass http://127.0.0.1:$api_port;
        }
    }
}
EOF
    nginx -t -q -p "$tmp" -e "$tmp/$stage-error.log" -c "$conf"
    echo "nginx -t: hexgate-$stage.conf ok"
}

# Directives only: comments (a `#` at the start of a token, not one inside a
# value), blank lines and surrounding whitespace dropped.
directives() {
    sed -E -e 's/(^|[[:space:]])#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/[[:space:]]+/ /g' -e '/^$/d' "$1"
}

# A port (on any host) or a zone name of the other stage in a file's
# directives.
wrong_stage() {
    local file="$1" other_port="$2" other_name="$3"
    if directives "$file" | grep -E ":${other_port}[0-9]{2}([^0-9]|$)|_${other_name}([^a-z0-9_]|$)"; then
        echo "$(basename "$file") names the other stage's port (${other_port}xx) or zone (_${other_name})" >&2
        return 0
    fi
    return 1
}

# Staging's directives written as prod's: 72xx ports as 70xx, _staging as _prod.
as_prod() {
    directives "$1" | sed -E -e 's/:72([0-9]{2})([^0-9]|$)/:70\1\2/g' -e 's/_staging([^a-z0-9_]|$)/_prod\1/g'
}

# These four files, and only these, may match the box's wildcards: anything
# else would reach the box without the checks below.
for name in hexgate-prod hexgate-staging hexgate-zones-prod hexgate-zones-staging; do
    if [[ ! -f "$here/$name.conf" ]]; then
        echo "$name.conf is missing" >&2
        exit 1
    fi
done
for f in "$here"/hexgate-prod*.conf "$here"/hexgate-staging*.conf "$here"/hexgate-zones-prod*.conf "$here"/hexgate-zones-staging*.conf; do
    case "$(basename "$f")" in
        hexgate-prod.conf | hexgate-staging.conf | hexgate-zones-prod.conf | hexgate-zones-staging.conf) ;;
        *) echo "$(basename "$f") matches a box include but is not one of the checked files" >&2; exit 1 ;;
    esac
done

check_stage prod 7000
check_stage staging 7200

for name in hexgate hexgate-zones; do
    # Both stages' zones share one http context on the box, so each name
    # carries its own stage's suffix.
    for stage in prod staging; do
        if directives "$here/$name-$stage.conf" | grep -oE 'zone=[A-Za-z0-9_]+' | grep -vE "_${stage}\$"; then
            echo "$name-$stage.conf: every zone name must end in _$stage" >&2
            exit 1
        fi
    done
    if wrong_stage "$here/$name-prod.conf" 72 staging || wrong_stage "$here/$name-staging.conf" 70 prod; then
        exit 1
    fi
    if ! diff <(directives "$here/$name-prod.conf") <(as_prod "$here/$name-staging.conf"); then
        echo "$name-prod.conf and $name-staging.conf differ beyond their ports and zone names" >&2
        exit 1
    fi
done
echo "prod and staging match, ports and zone names aside"

# The box: one http context, conf.d's zones wildcards for both stages, and
# each stage's server block with its wildcard include.
box="$tmp/box.conf"
cat >"$box" <<EOF
$(stub_head box)
    include "$here/hexgate-zones-prod*.conf";
    include "$here/hexgate-zones-staging*.conf";
    server {
        listen 127.0.0.1:8080;
        server_name prod.hexgate.test;
        include "$here/hexgate-prod*.conf";
        location / { proxy_pass http://127.0.0.1:7000; }
    }
    server {
        listen 127.0.0.1:8080;
        server_name staging.hexgate.test;
        include "$here/hexgate-staging*.conf";
        location / { proxy_pass http://127.0.0.1:7200; }
    }
}
EOF
nginx -t -q -p "$tmp" -e "$tmp/box-error.log" -c "$box"
echo "nginx -t: both stages together, as the box includes them ok"

# The directives inside one of prod's location blocks, by its exact header.
location_block() {
    directives "$here/hexgate-prod.conf" \
        | awk -v head="location $1 {" '$0 == head {inside=1; next} inside && /^}/{inside=0} inside'
}

# Each route's upstream on prod (staging follows through the drift check):
# 7000 api, 7001 collector, 7002 MCP server, 7003 policy assistant. A
# location missing from this table fails, so a new route has to say where it
# goes.
routes=("= /v1/traces 7001" "^~ /mcp 7002" "= /.well-known/oauth-protected-resource/mcp 7002"
        "= /.well-known/oauth-authorization-server 7000" "= /.well-known/jwks.json 7000" "^~ /v1/oauth/ 7000"
        "^~ /v1/assistant/ 7003"
        "= /api/auth/sign-in/sso 7004" "^~ /api/auth/sso/callback/ 7004" "^~ /api/auth/sso/saml2/sp/acs/ 7004"
        "= /api/auth/hexgate/handoff-token 7004"
        "= /api/auth/sign-out 7004" "^~ /v1/auth/sso/ 7000" "~ ^/v1/orgs/[^/]+/sso$ 7000"
        "~ ^/v1/orgs/[^/]+/sso/ 7000")
# The one location that answers 404 itself: the deny-by-default under /api/auth/.
deny="^~ /api/auth/"
while IFS= read -r header; do
    known=""
    [[ "location $deny {" == "$header" ]] && known=1
    for route in "${routes[@]}"; do
        [[ "location ${route% *} {" == "$header" ]] && known=1
    done
    if [[ -z "$known" ]]; then
        echo "hexgate-prod.conf: '$header' is not in check.sh's route table" >&2
        exit 1
    fi
done < <(directives "$here/hexgate-prod.conf" | grep -E '^location ')
for route in "${routes[@]}"; do
    port="${route##* }"
    match="${route% *}"
    if ! location_block "$match" | grep -qxF "proxy_pass http://127.0.0.1:$port;"; then
        echo "location $match does not proxy_pass to 127.0.0.1:$port on prod" >&2
        exit 1
    fi
done

traces_block="$(location_block "= /v1/traces")"

# Bytes in the collector's config; the cap is written in MiB here (`32m`).
collector_bytes="$(sed -nE 's/^[[:space:]]*max_request_body_size:[[:space:]]*([0-9]+).*/\1/p' "$here/../collector/config.yaml")"
proxy_mib="$(sed -nE 's/^client_max_body_size ([0-9]+)[mM];$/\1/p' <<<"$traces_block")"
if ! [[ "$collector_bytes" =~ ^[0-9]+$ && "$proxy_mib" =~ ^[0-9]+$ ]] \
    || (( collector_bytes != proxy_mib * 1024 * 1024 )); then
    echo "the /v1/traces client_max_body_size (want one value in MiB, e.g. 32m; read '${proxy_mib}')" \
         "is not the collector's max_request_body_size (one value in bytes; read '${collector_bytes}')" >&2
    exit 1
fi
echo "/v1/traces goes to the collector, body cap ${proxy_mib}m matches it"

# A buffered stream reaches the browser only when the turn ends, and the 60 s
# default read timeout cuts a turn that waits on a slow model. Both fail
# silently on the box, so they are checked here.
assistant_block="$(location_block "^~ /v1/assistant/")"
for want in "proxy_buffering off;" "proxy_read_timeout 330s;"; do
    if ! grep -qxF "$want" <<<"$assistant_block"; then
        echo "location ^~ /v1/assistant/ lacks '$want' on prod" >&2
        exit 1
    fi
done
if ! grep -qE '^limit_req zone=hexgate_assistant_prod( |;)' <<<"$assistant_block"; then
    echo "location ^~ /v1/assistant/ is not limited by zone hexgate_assistant_prod on prod" >&2
    exit 1
fi
echo "/v1/assistant/ goes to the assistant, rate-limited, unbuffered, with a 330s read timeout"

if [[ "$(location_block "$deny")" != "return 404;" ]]; then
    echo "location $deny must hold only 'return 404;' on prod" >&2
    exit 1
fi

# Every SSO route is rate-limited: Better Auth's limiter is off and the api
# has none, so a route without its zone has no limit at all.
sso_zones=("= /api/auth/sign-in/sso hexgate_auth_prod" "^~ /api/auth/sso/callback/ hexgate_auth_prod"
           "^~ /api/auth/sso/saml2/sp/acs/ hexgate_auth_prod"
           "= /api/auth/hexgate/handoff-token hexgate_auth_prod" "= /api/auth/sign-out hexgate_auth_prod"
           "^~ /v1/auth/sso/ hexgate_sso_prod" "~ ^/v1/orgs/[^/]+/sso$ hexgate_sso_prod"
           "~ ^/v1/orgs/[^/]+/sso/ hexgate_sso_prod")
for entry in "${sso_zones[@]}"; do
    match="${entry% *}" zone="${entry##* }"
    if ! location_block "$match" | grep -qE "^limit_req zone=$zone( |;)"; then
        echo "location $match is not limited by zone $zone on prod" >&2
        exit 1
    fi
done
echo "the SSO routes are rate-limited, and /api/auth/ is deny-by-default"

for stage in prod staging; do
    if directives "$here/hexgate-$stage.conf" | grep -E '^proxy_set_header( |$)'; then
        echo "hexgate-$stage.conf sets a header; set headers in the box's server block only (DEPLOY.md section 3)" >&2
        exit 1
    fi
done
echo "the includes set no header"

# Live: prod's include behind a running nginx, its upstream ports moved to
# 179xx (7000 is taken on macOS) and answered by stub servers that name
# themselves, so a request shows which service it reached. The table above
# says which locations exist, not which one nginx picks for a given path.
command -v curl >/dev/null || { echo "curl not found" >&2; exit 1; }
sed -E 's/127\.0\.0\.1:70([0-9]{2})/127.0.0.1:179\1/g' "$here/hexgate-prod.conf" >"$tmp/live-routes.conf"
cat >"$tmp/live.conf" <<EOF
$(stub_head live)
    include "$here/hexgate-zones-prod.conf";
    server { listen 127.0.0.1:17900; return 200 "api"; }
    server { listen 127.0.0.1:17904; return 200 "auth"; }
    server {
        listen 127.0.0.1:17980;
        include "$tmp/live-routes.conf";
        location / { proxy_pass http://127.0.0.1:17900; }
    }
}
EOF
nginx -p "$tmp" -e "$tmp/live-error.log" -c "$tmp/live.conf"
trap 'kill "$(cat "$tmp/live.pid" 2>/dev/null)" 2>/dev/null; rm -rf "$tmp"' EXIT
for _ in $(seq 50); do [[ -s "$tmp/live.pid" ]] && break; sleep 0.1; done

# Fails unless method $1 on path $2 answers "<status> <body>" starting with $3.
# $4, if given, is a file to send as the body.
# --path-as-is: curl would otherwise resolve the `..` itself. HEAD needs -I:
# with -X HEAD curl waits for a body that never comes.
expect() {
    local code method=(-X "$1")
    [[ "$1" == HEAD ]] && method=(-I)
    [[ -n "${4:-}" ]] && method+=(--data-binary "@$4")
    rm -f "$tmp/reply"
    code="$(curl -s --max-time 5 --path-as-is -o "$tmp/reply" -w '%{http_code}' "${method[@]}" "http://127.0.0.1:17980$2")" || true
    if [[ "$code $(cat "$tmp/reply" 2>/dev/null)" != "$3"* ]]; then
        echo "$1 $2 answered '$code $(cat "$tmp/reply" 2>/dev/null)' (want: $3)" >&2
        exit 1
    fi
}
expect POST /api/auth/sign-in/sso "200 auth"
expect GET /api/auth/sso/callback/sso_abc "200 auth"
expect POST /api/auth/sso/saml2/sp/acs/sso_abc "200 auth"
expect GET /api/auth/hexgate/handoff-token "200 auth"
expect POST /api/auth/sign-out "200 auth"
# The form with a SAML answer may be 256k, more than on any other auth path.
head -c $((250 * 1024)) /dev/zero >"$tmp/answer"
expect POST /api/auth/sso/saml2/sp/acs/sso_abc "200 auth" "$tmp/answer"
expect POST /api/auth/sso/callback/sso_abc 413 "$tmp/answer"
head -c $((257 * 1024)) /dev/zero >"$tmp/answer"
expect POST /api/auth/sso/saml2/sp/acs/sso_abc 413 "$tmp/answer"
for path in /api/auth/sso/register /api/auth/sso/update-provider /api/auth/jwks /api/auth/error \
        /api/auth/sso/callback/../register /api/auth/sso/saml2/sp/metadata/sso_abc \
        /api/auth/sso/saml2/sp/acs/../metadata/sso_abc /api/auth/sso/saml2/sp/slo/sso_abc \
        /api/auth/sso/callback/%2e%2e/%2e%2e/jwks /api/auth/internal/providers/x; do
    for method in GET HEAD POST; do expect "$method" "$path" 404; done
done
# /internal/ is never routed to auth: it falls to the api's catch-all.
expect GET /internal/providers/sso_abc "200 api"
expect GET /v1/auth/sso/discover "200 api"
expect PUT /v1/orgs/org-1/sso "200 api"
# Pasted SAML metadata: the api takes 256k of it, before JSON escaping.
head -c $((300 * 1024)) /dev/zero >"$tmp/metadata"
expect PUT /v1/orgs/org-1/sso "200 api" "$tmp/metadata"
expect POST /v1/orgs/org-1/sso/domains/a.example/verify 413 "$tmp/metadata"
head -c $((600 * 1024)) /dev/zero >"$tmp/metadata"
expect PUT /v1/orgs/org-1/sso 413 "$tmp/metadata"
expect POST /v1/orgs/org-1/sso/domains/a.example/verify "200 api"
echo "live: the allowlisted /api/auth/ paths reach auth, the rest of /api/auth/ is 404 for GET, HEAD and POST"
