# 04. Connection failures and recovery

April 14–24, 2026 · issues #21, #40 and #64, commit `f8698b8`

## A turn goes silent

On April 18 a Codex session stopped producing traffic for 81 minutes. Restarting Claude Code repeatedly failed, and the next Codex resume opened an isolated TUI. The investigation separated four problems.

| Symptom | Cause | Recovery principle |
| --- | --- | --- |
| New frontend rejected with code 4001 | The old socket still appeared open after its owner disappeared | Probe the incumbent before denying a replacement |
| Replies blocked indefinitely | The app-server never sent the final turn event | Use an inactivity watchdog and distinguish a forced recovery from successful completion |
| Thread selection changed during reconnect | Concurrent start and resume responses overwrote the current thread | Correlate results with explicit requests and their originating connections |
| Resumed TUI isolated from the bridge | The wrapper put connection flags before a subcommand that needed its own flags | Place owned flags after `resume` or `fork` and leave non-TUI commands alone |

## The socket reconnects but the session is uninitialized

On April 24 the upstream connection failed during a turn. It reopened one second later. The TUI had sent nothing during the outage, so its replay queue was empty. Three minutes later a `turn/steer` request failed with `Not initialized` and the TUI exited.

The reconnect path had restored transport without restoring protocol state. The fix replayed initialization during unexpected reconnects, just as on explicit session startup. A recovered connection needs the initialization handshake and the appropriate thread before ordinary traffic resumes. If restoration fails, surfacing a disconnect is safer than silently forwarding requests to an unusable session.

A useful regression test disconnects while the client is quiet and sends the next request only after reconnection. A second test sends requests during the outage to exercise the queue separately. The wrapper and adapter logs record whether the disconnect was intentional, whether a turn was active and whether the app-server socket was open.
