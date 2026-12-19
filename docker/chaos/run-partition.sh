#!/usr/bin/env bash
# Simulate a network outage by pausing the broker for six seconds between
# two batches of 50 events. The subscriber should receive all 100 events.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
C="docker compose -f docker/chaos/docker-compose.chaos.yml"

echo "[part] Starting the broker and subscriber..."; $C down -v >/dev/null 2>&1
$C up -d --build broker >/dev/null 2>&1; sleep 4
$C up -d sub >/dev/null 2>&1; sleep 3

echo "[part] wave1: 50 events"; $C run --rm -e CONN=1 -e COUNT=50 -e DELIVERY=store_if_offline pub 2>&1 | grep -aE 'PUBLISHED'
sleep 2
echo "[part] Pausing the broker for six seconds..."; $C pause broker >/dev/null 2>&1; sleep 6
echo "[part] ▶ unpause broker..."; $C unpause broker >/dev/null 2>&1; sleep 5
echo "[part] wave2: 50 events"; $C run --rm -e CONN=1 -e COUNT=50 -e DELIVERY=store_if_offline pub 2>&1 | grep -aE 'PUBLISHED'
sleep 5

$C stop -t 6 sub >/dev/null 2>&1
got=$($C logs sub 2>&1 | grep -aoE 'unique=[0-9]+' | grep -aoE '[0-9]+' | tail -1)
$C down -v >/dev/null 2>&1
echo
if [ "${got:-0}" = "100" ]; then
  echo "[part] PASS  Received ${got}/100 events across a six-second pause."; exit 0
else
  echo "[part] FAIL  Received ${got:-0}/100 events."
  echo "Check WebSocket heartbeats and reconnect logs. A stalled connection may need a close event to trigger reconnection."; exit 1
fi
