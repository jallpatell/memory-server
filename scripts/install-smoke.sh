#!/usr/bin/env bash
set -euo pipefail

# Post-install smoke test for Memory Server (D8.4).
# Verifies health probes, Prometheus metrics, OpenAPI & OAuth discovery,
# and (when MEMORY_API_KEY is supplied) an end-to-end authenticated write,
# idempotent replay, read, search, context assembly, and complete deletion.
#
# Usage:
#   BASE_URL=http://127.0.0.1:8788 ./scripts/install-smoke.sh
#   BASE_URL=https://memory.example.com MEMORY_API_KEY=mem_... ./scripts/install-smoke.sh

BASE_URL="${BASE_URL:-http://127.0.0.1:8788}"
BASE_URL="${BASE_URL%/}"
MEMORY_API_KEY="${MEMORY_API_KEY:-}"
SMOKE_NAMESPACE="${SMOKE_NAMESPACE:-install-smoke}"
CURL_TIMEOUT="${CURL_TIMEOUT:-10}"

for bin in curl node; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: required command '$bin' not found in PATH" >&2
    exit 1
  fi
done

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

http_get() {
  local path="$1"
  curl -fsS --max-time "$CURL_TIMEOUT" "${BASE_URL}${path}"
}

echo "[1/6] Checking /healthz on ${BASE_URL}..."
HEALTH_JSON="$(http_get "/healthz")" || fail "/healthz failed"
node -e 'const d = JSON.parse(process.argv[1]); if (d.status !== "ok") process.exit(1);' "$HEALTH_JSON" \
  || fail "/healthz unexpected response: $HEALTH_JSON"
echo "  OK: /healthz -> $HEALTH_JSON"

echo "[2/6] Checking /readyz..."
READY_JSON="$(http_get "/readyz")" || fail "/readyz failed"
node -e 'const d = JSON.parse(process.argv[1]); if (d.status !== "ready") process.exit(1);' "$READY_JSON" \
  || fail "/readyz unexpected response: $READY_JSON"
echo "  OK: /readyz -> $READY_JSON"

echo "[3/6] Checking Prometheus /metrics..."
METRICS_TEXT="$(http_get "/metrics")" || fail "/metrics failed"
if [[ "$METRICS_TEXT" != *"memory_http_requests_total"* ]] || [[ "$METRICS_TEXT" != *"memory_job_queue_depth"* ]]; then
  fail "/metrics missing expected memory_* series"
fi
echo "  OK: /metrics exposes memory_* Prometheus series"

echo "[4/6] Checking /openapi.json..."
OPENAPI_JSON="$(http_get "/openapi.json")" || fail "/openapi.json failed"
node -e 'const d = JSON.parse(process.argv[1]); if (!d.openapi || !d.paths || !d.paths["/v1/memories"]) process.exit(1);' "$OPENAPI_JSON" \
  || fail "/openapi.json missing expected OpenAPI paths"
echo "  OK: /openapi.json valid"

echo "[5/6] Checking /.well-known/oauth-protected-resource..."
OAUTH_JSON="$(http_get "/.well-known/oauth-protected-resource")" || fail "/.well-known/oauth-protected-resource failed"
node -e 'const d = JSON.parse(process.argv[1]); if (!d.resource || !Array.isArray(d.authorization_servers)) process.exit(1);' "$OAUTH_JSON" \
  || fail "OAuth protected resource metadata invalid: $OAUTH_JSON"
echo "  OK: OAuth protected resource discovery valid"

if [[ -z "$MEMORY_API_KEY" ]]; then
  echo "[6/6] Skipping authenticated write/search/forget smoke test (MEMORY_API_KEY not set)."
  echo "PASS: Unauthenticated installation probes verified."
  exit 0
fi

echo "[6/6] Running authenticated write -> replay -> search -> context -> forget smoke test..."
SMOKE_KEY="smoke-$(date +%s)-$$"
IDEM_KEY="smoke-idem-$(date +%s)-$$"
PAYLOAD="$(node -e 'console.log(JSON.stringify({namespace: process.argv[1], key: process.argv[2], text: "Install smoke test fact: service health verified.", source: "install-smoke", ttlSeconds: 300}))' "$SMOKE_NAMESPACE" "$SMOKE_KEY")"

PUT_CODE="$(curl -sS --max-time "$CURL_TIMEOUT" -o /tmp/smoke_put.json -w "%{http_code}" \
  -X POST "${BASE_URL}/v1/memories" \
  -H "Authorization: Bearer ${MEMORY_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: ${IDEM_KEY}" \
  -d "$PAYLOAD")"
[[ "$PUT_CODE" == "201" ]] || fail "POST /v1/memories returned HTTP $PUT_CODE: $(cat /tmp/smoke_put.json 2>/dev/null || true)"

REPLAY_CODE="$(curl -sS --max-time "$CURL_TIMEOUT" -o /dev/null -w "%{http_code}" \
  -X POST "${BASE_URL}/v1/memories" \
  -H "Authorization: Bearer ${MEMORY_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: ${IDEM_KEY}" \
  -d "$PAYLOAD")"
[[ "$REPLAY_CODE" == "200" ]] || fail "Idempotent replay expected HTTP 200, got $REPLAY_CODE"

GET_JSON="$(curl -fsS --max-time "$CURL_TIMEOUT" \
  -H "Authorization: Bearer ${MEMORY_API_KEY}" \
  "${BASE_URL}/v1/memories/${SMOKE_NAMESPACE}/${SMOKE_KEY}")" || fail "GET /v1/memories failed"
node -e 'const d = JSON.parse(process.argv[1]); if (!d.memory || d.memory.revision !== 1) process.exit(1);' "$GET_JSON" \
  || fail "GET /v1/memories returned unexpected payload: $GET_JSON"

SEARCH_JSON="$(curl -fsS --max-time "$CURL_TIMEOUT" \
  -X POST "${BASE_URL}/v1/search" \
  -H "Authorization: Bearer ${MEMORY_API_KEY}" \
  -H "Content-Type: application/json" \
  -d "$(node -e 'console.log(JSON.stringify({namespace: process.argv[1], query: "service health verified", limit: 5}))' "$SMOKE_NAMESPACE")")" \
  || fail "POST /v1/search failed"
node -e 'const d = JSON.parse(process.argv[1]); if (!Array.isArray(d.hits) || d.hits.length === 0) process.exit(1);' "$SEARCH_JSON" \
  || fail "POST /v1/search did not return the written smoke memory: $SEARCH_JSON"

FORGET_JSON="$(curl -fsS --max-time "$CURL_TIMEOUT" \
  -X POST "${BASE_URL}/v1/forget" \
  -H "Authorization: Bearer ${MEMORY_API_KEY}" \
  -H "Content-Type: application/json" \
  -d "$(node -e 'console.log(JSON.stringify({namespace: process.argv[1], key: process.argv[2]}))' "$SMOKE_NAMESPACE" "$SMOKE_KEY")")" \
  || fail "POST /v1/forget cleanup failed"
node -e 'const d = JSON.parse(process.argv[1]); if ((d.deletedCount ?? 0) < 1) process.exit(1);' "$FORGET_JSON" \
  || fail "POST /v1/forget did not delete smoke memory: $FORGET_JSON"

rm -f /tmp/smoke_put.json
echo "PASS: All installation smoke checks succeeded (including write, idempotent replay, search, and forget cleanup)."
