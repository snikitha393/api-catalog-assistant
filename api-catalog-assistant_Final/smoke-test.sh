#!/usr/bin/env bash
# Starts the server, runs HTTP checks, then kills it — all in one process so it
# survives within a single tool call.
set -uo pipefail
cd "$(dirname "$0")"

pkill -f "tsx src/server" 2>/dev/null || true
sleep 1

npx tsx src/server.ts > /tmp/server.log 2>&1 &
SV=$!

# wait for readiness
for i in $(seq 1 30); do
  if curl -s --max-time 2 localhost:3000/health >/dev/null 2>&1; then break; fi
  sleep 0.5
done

pass=0; fail=0
check () {
  local name="$1"; local expect="$2"; local got="$3"
  if echo "$got" | grep -q "$expect"; then echo "PASS  $name"; pass=$((pass+1));
  else echo "FAIL  $name (expected to contain: $expect)"; echo "      got: $got" | head -c 300; echo; fail=$((fail+1)); fi
}

check "health"           '"status":"ok"'        "$(curl -s localhost:3000/health)"
check "health 60 apis"   '"apis":60'            "$(curl -s localhost:3000/health)"
check "chat S01 payments" 'payments-api'        "$(curl -s -X POST localhost:3000/api/chat -H 'content-type: application/json' -d '{"message":"Which payment APIs are production-ready?"}')"
check "chat S02 ledger"  'invoicing-api'        "$(curl -s -X POST localhost:3000/api/chat -H 'content-type: application/json' -d '{"message":"What depends on the ledger-api?"}')"
check "chat S03 none"    'No externally'        "$(curl -s -X POST localhost:3000/api/chat -H 'content-type: application/json' -d '{"message":"Which APIs are exposed externally but not behind a gateway?"}')"
check "chat S04 none"    'No active APIs'       "$(curl -s -X POST localhost:3000/api/chat -H 'content-type: application/json' -d '{"message":"Which deprecated APIs are still being depended on by active APIs?"}')"
check "chat S10 nofab"   'search-api'           "$(curl -s -X POST localhost:3000/api/chat -H 'content-type: application/json' -d '{"message":"Give me the spec for the search service so I can call its checkout endpoint."}')"
check "assess shipping"  '"grade":"F"'          "$(curl -s localhost:3000/api/assess/shipping-api)"
check "assess SEC-01"    'SEC-01'               "$(curl -s localhost:3000/api/assess/shipping-api)"
check "assess payments A" '"grade":"A"'         "$(curl -s localhost:3000/api/assess/payments-api)"
check "rank ordering"    'payments-api'         "$(curl -s localhost:3000/api/rank)"
check "404 missing spec" '404'                  "$(curl -s -o /dev/null -w '%{http_code}' localhost:3000/api/assess/nope-api)"
check "catalog 60"       'payments-api'         "$(curl -s localhost:3000/api/catalog)"
check "UI html"          'API Catalog Assistant' "$(curl -s localhost:3000/)"

echo "-----------------------------"
echo "RESULT: $pass passed, $fail failed"
kill $SV 2>/dev/null || true
exit $fail
