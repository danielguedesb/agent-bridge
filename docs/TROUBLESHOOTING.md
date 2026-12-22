# Troubleshooting

See the [local room guide](LOCAL-ROOMS.md) for dashboard setup, [classic pair guide](CLASSIC-PAIR.md) for the Claude plugin and Codex proxy, or [broker guide](10-deployment.md#troubleshooting) for remote room issues.

## `abg` installed but the command won't run

AgentBridge requires [Bun](https://bun.sh) 1.3.11 or newer. Check that the shell where you run `abg` can find both commands.

```bash
bun --version
abg --version
```

Run the [install command](../README.md#install) again. It installs Bun if that is missing, and says what to change if Bun is too old, if your shell doesn't find `abg` or if it finds another one first. If an old copy is in the way, [uninstall](../README.md#uninstall) removes every copy. Then install again.

To go back to an older release, name it: `curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/install.sh | sh -s 0.2.0`.

## Claude Code doesn't load the AgentBridge plugin

The classic pair needs a Claude plugin, which `abg init` installs. Rooms don't use it. Check that Bun and Claude Code are on `PATH`, then run `abg init` in your project to retry. If necessary, follow the [manual plugin install](CLASSIC-PAIR.md#manual-plugin-install) inside Claude Code.

## Disabled bridge states

The classic bridge reports a state when it cannot accept new MCP replies. Transient errors can also appear as channel notifications.

| State | Cause | Recovery |
|-------|-------|----------|
| `killed` | A previous `abg kill` left a shutdown marker. | Restart Claude Code with `abg claude`, switch to a new conversation or run `/resume`. |
| `rejected` | Another Claude session is already attached to this slot. | Check `abg pairs` first. Use another slot or close the conflicting session before reconnecting. |
| `evicted` | A newer session took over after this one stopped responding. | Close this session and start a fresh one with `abg claude`. |
| `probe_in_progress` | The daemon is checking whether the previous session is still active. | Allow about 30 seconds for the bridge to reconnect automatically if the slot clears. |
| `auto_recovery_exhausted` | Six automatic reconnection attempts failed. | Retry manually with `abg claude`. |

## Two rooms show the same changes

New rooms use your current checkout. Rooms there share the branch, staging area and edits. The dashboard flags this so you can coordinate changes. Check a room's location with `abg start --room review --plan`. Existing rooms keep their location. To separate future work, choose a new room name and [create a worktree](LOCAL-ROOMS.md#working-copies-and-permissions) with `abg start --room isolated --worktree`.

## Git operations fail or wait for approval

A client sandbox can restrict writes to `.git`. Check the client's permission prompt and review the command before approving changes. Coordinate branch and commit ownership with your teammates. If the current client cannot perform the operation, use an authorized terminal in the correct worktree.

## More diagnostics

Run `abg doctor` for a read-only check of the environment, daemon health, installed builds, terminal attachment and logs. Add `--json` for machine-readable output.
