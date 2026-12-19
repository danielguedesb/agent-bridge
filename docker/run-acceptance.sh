#!/usr/bin/env bash
#
# Build the scenario, wait for the clients and save logs and exit codes.
# Every agent must exit successfully. Keep the runner compatible with Bash 3.2.

set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

COMPOSE="docker compose -f docker/docker-compose.scenario.yml"
RESULTS="docs/test-plans/13-acceptance-results.md"
AGENTS="alice bob bob2 carol dave intruder"

echo "[run] Cleaning up the previous run..."; $COMPOSE down -v >/dev/null 2>&1
echo "[run] Building and starting provisioner, broker and agents..."
$COMPOSE up -d --build || { echo "[run] compose up failed"; exit 1; }

echo "[run] Waiting for agent checks..."
codes=""
for a in $AGENTS; do
  # Include stopped containers. Quick agents can exit before docker wait starts.
  cid=$($COMPOSE ps -aq "$a" 2>/dev/null)
  if [ -z "$cid" ]; then c="NO_CONTAINER"; else c=$(docker wait "$cid" 2>/dev/null || echo WAIT_ERR); fi
  echo "  $a → exit $c"
  codes="${codes}${a} ${c}"$'\n'
done

LOGS=$($COMPOSE logs --no-color --timestamps 2>&1)
nbad=$(printf '%s' "$codes" | awk 'NF>=2 && $2!="0"{n++} END{print n+0}')
if [ "$nbad" -eq 0 ]; then overall="PASS ✅"; else overall="FAIL ❌"; fi

mkdir -p docs/test-plans
{
  echo "# Docker acceptance run"
  echo
  echo "- Run at $(date '+%Y-%m-%d %H:%M:%S %z')"
  echo "- Branch $(git branch --show-current 2>/dev/null) · HEAD $(git rev-parse --short HEAD 2>/dev/null)"
  echo "- One broker, six simulated clients and a provisioner"
  echo
  echo "## Overall result  ${overall}"
  echo
  echo "## Exit codes (zero means all assertions passed)"
  echo
  echo "| Agent | Exit code |"
  echo "|---|---|"
  printf '%s' "$codes" | while read -r a c; do [ -n "$a" ] && echo "| $a | $c |"; done
  echo
  echo "## Assertions (sorted, duplicates removed)"
  echo '```'
  printf '%s' "$LOGS" | grep -aE 'ASSERT ' | sed -E 's/^[^ ]+ +//' | sort -u
  echo '```'
  echo
  echo "## Identity provisioning, room membership and session continuity"
  echo '```'
  printf '%s' "$LOGS" | grep -aE 'provision' | sed -E 's/^[^ ]+ +//'
  echo '```'
  echo
  echo "## Events received by each client"
  echo '```'
  printf '%s' "$LOGS" | grep -aE 'RECV ' | sed -E 's/^[^ ]+ +//'
  echo '```'
  echo
  echo "## Broker log excerpt"
  echo '```'
  printf '%s' "$LOGS" | grep -aE '\[broker\]' | sed -E 's/^[^ ]+ +//' | head -40
  echo '```'
  echo
  echo "## Coverage"
  echo "- This simulation checks completion broadcasts, direct messages, late joins, offline replay, identity disambiguation, token rejection and event payloads."
  echo "- Live interactive CLIs, local pair behavior and Tailscale ACLs require separate checks. See [deployment guidance](../10-deployment.md)."
} > "$RESULTS"

echo "[run] Shutting down..."; $COMPOSE down -v >/dev/null 2>&1
echo
echo "[run] Acceptance result  ${overall}"
echo "[run] Full report in $RESULTS"
[ "$nbad" -eq 0 ]
