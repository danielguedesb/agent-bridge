#!/usr/bin/env bash
# Publish COUNT events per concurrent connection. Verify the subscriber receives every event.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
C="docker compose -f docker/chaos/docker-compose.chaos.yml"
CONN=${CONN:-50}; COUNT=${COUNT:-20}; TOTAL=$((CONN * COUNT))

echo "[load] Starting the broker and subscriber..."; $C down -v >/dev/null 2>&1
$C up -d --build broker >/dev/null 2>&1; sleep 4
$C up -d sub >/dev/null 2>&1; sleep 3

echo "[load] Sending $COUNT events on each of $CONN connections ($TOTAL events)..."
$C run --rm -e CONN="$CONN" -e COUNT="$COUNT" -e DELIVERY=store_if_offline pub 2>&1 | grep -aE 'PUBLISHED'

# Poll subscriber heartbeats for up to 40 seconds.
got=0
for _ in $(seq 1 40); do
  got=$($C logs sub 2>&1 | grep -aoE 'unique=[0-9]+' | grep -aoE '[0-9]+' | tail -1)
  [ "${got:-0}" -ge "$TOTAL" ] 2>/dev/null && break
  sleep 1
done
health=$(curl -sS -m 3 http://127.0.0.1:4700/healthz 2>/dev/null)
$C stop -t 6 sub >/dev/null 2>&1
got=$($C logs sub 2>&1 | grep -aoE 'unique=[0-9]+' | grep -aoE '[0-9]+' | tail -1)
$C down -v >/dev/null 2>&1
echo
echo "[load] sub unique=${got:-0}/$TOTAL ; broker /healthz=$health"
if [ "${got:-0}" = "$TOTAL" ]; then
  echo "[load] PASS  Received all $TOTAL events."; exit 0
else
  echo "[load] FAIL  Received ${got:-0}/$TOTAL events."; exit 1
fi
