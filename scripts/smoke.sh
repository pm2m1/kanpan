#!/usr/bin/env bash
# Smoke test for a deployed (or local) Kanpan API. Creates one short shift,
# checks idempotency and authorization, then ends it. Prints PASS or exits 1.
#   scripts/smoke.sh https://xxxx.execute-api.ap-south-1.amazonaws.com
#   scripts/smoke.sh http://localhost:8787/api
set -euo pipefail
API="${1:?usage: scripts/smoke.sh <api-base-url>}"
API="${API%/}"
j() { python3 -c "import sys,json; print(json.load(sys.stdin)$1)"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

[ "$(curl -s -o /dev/null -w '%{http_code}' "$API/health")" = 200 ] || fail "health"
S=$(curl -s -X POST "$API/sessions" -H 'content-type: application/json' -d '{"intervalMin":2,"riderLabel":"Smoke","contactLabel":"Test"}')
SID=$(echo "$S" | j "['sessionId']"); RT=$(echo "$S" | j "['riderToken']"); CT=$(echo "$S" | j "['contactToken']")
KEY="smoke-$(date +%s)"
c1=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/sessions/$SID/checkins" -H "authorization: Bearer $RT" -H 'content-type: application/json' -d "{\"key\":\"$KEY\"}")
c2=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/sessions/$SID/checkins" -H "authorization: Bearer $RT" -H 'content-type: application/json' -d "{\"key\":\"$KEY\"}")
[ "$c1" = 201 ] && [ "$c2" = 200 ] || fail "check-in $c1 then duplicate $c2 (want 201, 200)"
n=$(curl -s "$API/sessions/$SID" -H "authorization: Bearer $CT" | j "['events']" | grep -o "'received'" | wc -l | tr -d ' ')
[ "$n" = 1 ] || fail "expected 1 receipt, got $n"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/sessions/$SID/checkins" -H "authorization: Bearer $CT" -H 'content-type: application/json' -d '{"key":"contact-try-1"}')" = 403 ] || fail "contact could check in"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$API/sessions/$SID" -H "authorization: Bearer xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")" = 404 ] || fail "wrong token not rejected"
curl -s -X POST "$API/sessions/$SID/end" -H "authorization: Bearer $RT" > /dev/null
echo "PASS  session ${SID:0:6}…  (tokens not printed)"
