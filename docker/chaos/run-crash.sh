#!/usr/bin/env bash
# Verify offline delivery survives a broker crash. Publish to an offline
# subscriber, kill the broker, restart on the same volume and drain the queue.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
C="docker compose -f docker/chaos/docker-compose.chaos.yml"
N=${N:-200}

echo "[crash] Cleaning up and starting the broker..."; $C down -v >/dev/null 2>&1
$C up -d --build broker >/dev/null 2>&1 || { echo "Failed to start the broker"; exit 1; }
sleep 4

echo "[crash] Publishing $N store_if_offline events to the offline subscriber..."
$C run --rm -e CONN=1 -e COUNT="$N" -e DELIVERY=store_if_offline pub 2>&1 | grep -aE 'PUBLISHED'
sleep 1

echo "[crash] Sending SIGKILL to the broker..."
$C kill -s SIGKILL broker >/dev/null 2>&1
sleep 1
echo "[crash] Restarting the broker on the same volume..."
$C up -d broker >/dev/null 2>&1
sleep 4

echo "[crash] Reconnecting subscriber to drain pending events..."
out=$($C run --rm -e MODE=drain sub 2>&1)
echo "$out" | grep -aE 'DRAINED|sub\]'
got=$(printf '%s' "$out" | grep -aoE 'DRAINED unique=[0-9]+' | grep -aoE '[0-9]+' | tail -1)

$C down -v >/dev/null 2>&1
echo
if [ "${got:-0}" = "$N" ]; then
  echo "[crash] PASS  Drained ${got}/${N} events after restart."
  exit 0
else
  echo "[crash] FAIL  Drained ${got:-0}/${N} events after restart."
  exit 1
fi
