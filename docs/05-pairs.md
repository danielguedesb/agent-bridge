# 05. Independent pairs and recovery

May 20–June 10, 2026 · issues #68 and #73, PRs #96 and #98–101

Each project directory can host multiple named pairs. A pair isolates its daemon, ports, logs, state files and shutdown sentinel from other pairs. Use the same name in each terminal for one collaboration. Choose a different name for unrelated work.

```bash
abg --pair work claude --safe
abg --pair work codex --safe  # another terminal in the same directory
abg pairs
abg --pair work doctor
```

## Allocation

The pair registry uses the canonical directory and pair name to distinguish workspaces. A cross-process lock protects allocation. Slot zero uses ports 4500, 4501 and 4502 for the app-server, proxy and control connection. Each successive slot adds 10 to each port. State goes under `pairs/<pairId>/` in the platform state directory.

The CLI passes resolved ports and paths through the child environment. This lets a plugin find the same daemon as the CLI. A fresh lookup must verify the stored daemon identity and current port assignments before reusing a process.

## Connection contention

The original Claude frontend check could reject a new connection indefinitely after a crash. A replacement now triggers a liveness challenge. A timely pong protects the active session. If the probe times out, the daemon can evict the stale connection. Serializing challenges for the contested connection prevents two simultaneous replacements.

Channel delivery became the default for Claude. A failed push goes to an in-memory queue that `get_messages` can drain. The old `AGENTBRIDGE_MODE=pull` setting was retired.

## Operations

Use `abg pairs prune` to preview stranded registry entries and orphaned directories. Review the list before applying it with `--apply`. Use `abg --pair work kill` to stop only the named pair in this directory.

## Manual configuration

Ordinary launches resolve the pair from the directory and name. To retain manually pinned `AGENTBRIDGE_STATE_DIR`, `AGENTBRIDGE_CONTROL_PORT`, `CODEX_WS_PORT` or `CODEX_PROXY_PORT` values in classic single-pair mode, set `AGENTBRIDGE_MANUAL=1` alongside them and omit `--pair`. Otherwise the directory-derived pair overrides inherited settings.
