# 06. Turn coordination protocol

June 11, 2026 · versions 0.1.7–0.1.13

The original Claude and Codex integration relied on working and finished notices. The protocol added separate state for the Codex turn and the bridge's attention window. This made a stalled turn distinguishable from ordinary pacing.

| `turnPhase` | Meaning |
| --- | --- |
| `idle` | No active turn |
| `running` | A turn is in progress |
| `stalled` | The inactivity watchdog detected silence. Traffic can restore the running phase. |
| `aborted` | The last turn ended abnormally and no new turn has started |

The compatibility field `turnInProgress` covers running and stalled turns. `attentionWindowActive` tracks the independent delivery window. Status changes should be consistent across health checks, saved status and the control connection.

## Replies during a turn

The default busy guard rejects a new turn while another is active. The original `reply` tool added two explicit alternatives.

- `on_busy: "steer"` sends a correction to the running turn. The adapter supplies the `expectedTurnId` learned from `turn/started`. If that ID is missing or stale, report the failure and preserve the original turn.
- `on_busy: "interrupt"` stops work that has become obsolete before requesting a replacement turn. Recheck attachment and quota after the asynchronous interrupt. A different connection may now own the session.

An accepted write acknowledges an attempt. A separate `turn_started` event correlates the request and idempotency key with the thread and turn that actually started. Stable message IDs allow bounded deduplication on the receiving side.

## Recovery and local controls

The control connection checks a capability token and protocol version on attach. WebSocket origin checks limit browser access. A valid connection must also own the session it is attempting to control.

An atomic `daemon.json` records process identity and whether startup is still in progress. This avoids combining an old status file with a new PID. The CLI added `abg resume` and `abg logs` to make recovery easier to inspect.
