# Docker acceptance plan for shared rooms

This scenario exercises the broker protocol across containers. The client types are labels on simulated participants that use the real [broker client](../../src/broker-client.ts). Interactive Claude Code and Codex sessions, local daemon behavior and Tailscale access controls require separate checks.

## Run

From the repository root with Docker Compose available, run the following script. It removes the previous scenario and its volumes, builds and runs the stack, collects exit codes and logs, rewrites [the results file](13-acceptance-results.md), and tears down the test containers and volumes.

```bash
bash docker/run-acceptance.sh
```

To watch logs in another terminal, run `docker compose -f docker/docker-compose.scenario.yml logs -f`. The script expects all six simulated clients to exit with code zero. Inspect the assertion lines in the report as well, including the provisioner's continuity check.

## Scenario

The [provisioner](../../docker/provision-scenario.ts) sets up five identities in one room. Six [simulated clients](../../docker/scenario-agent.ts) connect to one broker using the [scenario stack](../../docker/docker-compose.scenario.yml).

| Participant | Expected behavior | Assertion IDs |
| --- | --- | --- |
| `provision` | Starting the same session twice produces new and resumed states | `s13-5-session-continuity` |
| `alice` (Claude) | Publishes the `auth/v1` milestone without an echo, receives Bob's acknowledgement and publishes again while Dave is offline | `s13-1-from-skip`, `s13-2-dm-roundtrip`, `s13-4-offline-trigger` |
| `bob` (Codex) | Receives Alice's contract and an addressed message | `s13-1-completion`, `s13-2-dm-recv` |
| `bob2` (Codex) | Shares Bob's display name, receives the broadcast and never receives Bob's directed message | `s13-6-broadcast-all`, `s13-6-dm-disambiguation` |
| `carol` (Gemini) | Joins late and sees the whiteboard containing `auth/v1` | `s13-3-whiteboard-on-join` |
| `dave` (Claude) | Reconnects and receives the stored completion | `s13-4-offline-replay` |
| `intruder` | A bogus token fails authentication | `s13-7-psk` |

Check that the completion payloads contain summaries and Git references. The broker does not need a mounted copy of the project. Test the original local flow separately with `bun test src/integration-test`. For real devices, follow the [three-machine checklist](../10-deployment.md#verify-three-machines).
