#!/usr/bin/env bash
# Sample broker memory and /healthz after each load round.
# Increase ROUNDS to run a longer soak test.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
C="docker compose -f docker/chaos/docker-compose.chaos.yml"
ROUNDS=${ROUNDS:-10}; PER=${PER:-200}; CONN=${CONN:-5}

echo "[soak] Starting the broker and subscriber..."; $C down -v >/dev/null 2>&1
$C up -d --build broker >/dev/null 2>&1; sleep 4
$C up -d sub >/dev/null 2>&1; sleep 2

bid=$($C ps -q broker)
mem0=""; memN=""; fail=0
for r in $(seq 1 "$ROUNDS"); do
  $C run --rm -e CONN="$CONN" -e COUNT="$PER" pub >/dev/null 2>&1
  mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$bid" 2>/dev/null | awk '{print $1}')
  health=$(curl -sS -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:4700/healthz 2>/dev/null)
  echo "[soak] Round $r/$ROUNDS  broker mem=$mem healthz=$health"
  [ "$health" = "200" ] || fail=1
  [ -z "$mem0" ] && mem0=$mem; memN=$mem
done
got=$($C logs sub 2>&1 | grep -aoE 'unique=[0-9]+' | grep -aoE '[0-9]+' | tail -1)
$C stop -t 6 sub >/dev/null 2>&1; $C down -v >/dev/null 2>&1
echo
echo "[soak] Subscriber received ${got:-0} unique events (expected $((ROUNDS*PER*CONN))). Memory started at $mem0 and ended at $memN."
if [ "$fail" = "0" ]; then
  echo "[soak] PASS  All /healthz checks returned 200."; exit 0
else
  echo "[soak] FAIL  At least one /healthz check failed."; exit 1
fi
