#!/usr/bin/env bash
# Regenerate the parity fixtures with the Python SDK of this repository.
#
# Needs: uv and opa (the version tests.yml pins). The Python SDK is the one at
# the root of the monorepo, run through `uv run`, so the fixtures follow it.
#
# For each fixtures/<name>/policy.yaml: build + sign the bundle with the test
# key, then record the Python SDK's decisions in fixtures/<name>/expected.json.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
KEYS="$ROOT/fixtures/keys"

command -v uv >/dev/null || { echo "uv not found: https://docs.astral.sh/uv/" >&2; exit 1; }
command -v opa >/dev/null || { echo "opa not found: https://www.openpolicyagent.org/docs/#running-opa" >&2; exit 1; }

py() { uv run --project "$REPO" --python 3.13 "$@"; }

# The private key is gitignored: create a fresh test keypair when it is missing.
# The bundles are re-signed below, so they always match the committed .public.
if [[ ! -f "$KEYS/test.private" ]]; then
  rm -f "$KEYS/test.public"
  py hexgate policy keygen --out "$KEYS/test"
fi

for dir in "$ROOT"/fixtures/*/; do
  [[ -f "$dir/policy.yaml" ]] || continue
  echo "==> $(basename "$dir")"
  py hexgate policy build "$dir/policy.yaml" --sign-key "$KEYS/test.private"
  py python "$ROOT/scripts/record_expected.py" "$dir" "$KEYS/test.public"
done

# A module that calls a builtin OPA leaves to the host (time.now_ns): both
# SDKs must refuse to evaluate it.
echo "==> wasm_edge"
tmp="$(mktemp -d)"
opa build -t wasm -e hexgate/policy/decision "$ROOT/fixtures/wasm_edge/builtin.rego" -o "$tmp/bundle.tar.gz"
tar -xzf "$tmp/bundle.tar.gz" -C "$tmp" /policy.wasm 2>/dev/null || tar -xzf "$tmp/bundle.tar.gz" -C "$tmp" policy.wasm
cp "$tmp/policy.wasm" "$ROOT/fixtures/wasm_edge/builtin.wasm"
rm -rf "$tmp"

# Role union on hand-built verdict tables (approvals, hints, reason bound).
echo "==> role union scenarios"
py python "$ROOT/scripts/record_combine.py" "$ROOT/test/data/py-combine.json"
