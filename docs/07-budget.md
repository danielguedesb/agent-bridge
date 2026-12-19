# 07. Quota coordination

June 10–18, 2026 · versions 0.1.14–0.1.22

The optional quota guard estimates how long a subscription can sustain the current workload. Two accounts with equal percentages remaining can have very different capacities. The original Claude and Codex integration therefore compares estimated time remaining across the five-hour and weekly windows.

## Inputs and policy

The companion guard owns sampling, rate estimation, confidence and history. It can supply `burn_rate_pct_per_hour`, `burn_confident`, `runway_seconds` and `depleted_at_epoch`. The bridge validates the estimates, selects the limiting window and formats the result. A bad estimate need not invalidate an otherwise useful quota reading.

The original fixed 90% pause threshold could freeze work for hours just before a reset. The later policy considers the time until reset, projected usage, a reserve for finishing work and measurement uncertainty. The design targeted 98% utilization with a dynamic threshold. Stale data must not reopen an already paused window. See [budget decisions](../src/budget/budget-decision.ts) for the current rules.

## New work and finishing work

| State | New work | Work in progress |
| --- | --- | --- |
| `open` | Allowed | Continue |
| `admission-closed` | Reject new starts | Allow steering and a limited number of `wrap_up: true` turns |
| `closed` | Reject ordinary starts | Preserve the running turn and reserve a system checkpoint opportunity under the policy |

The wrap-up allowance is recorded per window so restarting the daemon cannot reset it. If a request waits for an interrupt, the bridge checks admission again before starting the replacement.

## Resume

At a turn boundary the guard can write a checkpoint and a pending record. When the relevant window refreshes, the bridge can queue a Codex turn or notify Claude through its channel. Claude acknowledges with `ack_resume`. Retries and a session-start fallback cover missed pushes. Persistent completion records prevent duplicate attempts after restart.

Use `abg budget --json` for the daemon snapshot. The companion guard is optional, and each harness still enforces its own account limits.

Key changes include PRs #97, #160, #162, #165–176, #178–182 and #184.
