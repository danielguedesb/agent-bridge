# Classic Claude Code and Codex pair

The classic bridge connects one Claude Code channel to one Codex thread. It supports pushed messages, recovery of the last thread and optional quota coordination. For a dashboard, repeated clients or Google Antigravity, see [local rooms](LOCAL-ROOMS.md).

## Quick start

Install Claude Code 2.1.80 or newer and Codex CLI. Sign in to both and check that `claude` and `codex` run from your shell. Windows support is experimental and needs the [development setup](#install-for-local-development).

Install AgentBridge. It runs on [Bun](https://bun.sh) 1.3.11 or newer, which this command adds if it is missing. Follow its last lines, which can ask you to open a new terminal. If the computer has the original project, [remove that first](../README.md#coming-from-the-original-project). Later, `abg update` installs the latest release. Then run `abg init` in your project again and restart Claude Code.

```bash
curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/install.sh | sh
```

Run `abg init` once in your project directory. It checks dependencies, registers the Claude plugin and prepares the project files. Open two terminals in that same directory.

```bash
abg claude   # Terminal 1
abg codex    # Terminal 2
```

Give either client a task and ask it to agree on file ownership with its peer before editing. For example, ask Claude to investigate a failing test and have Codex reproduce the failure independently.

**Permissions follow the native clients by default.** Setting `AGENTBRIDGE_SAFE=0` requests `--yolo` for Codex or `--dangerously-skip-permissions` for Claude Code. This can allow unrestricted file edits and command execution. Use `--safe` to suppress the request. Explicit native options such as `--sandbox` or `--permission-mode` take precedence.

### Manual plugin install

If `abg init` can't install the plugin, enter these commands in Claude Code.

```text
/plugin marketplace add danielguedesb/agent-bridge
/plugin install agentbridge@agentbridge
/reload-plugins
```

A plugin that you installed this way doesn't follow `abg update`. Update it in your shell, then restart Claude Code.

```bash
claude plugin marketplace update agentbridge
claude plugin update agentbridge@agentbridge
```

To remove only the plugin, run `claude plugin marketplace remove agentbridge`.

### Install for local development

From the AgentBridge repository, build the CLI and plugin and register the local marketplace.

```bash
bun install --frozen-lockfile --ignore-scripts
bun src/cli.ts dev
alias abg="$PWD/dist/cli.js"
```

The alias applies to the current shell. Use `bun link` to expose the local CLI across terminals. Restart Claude Code after updating the plugin. Run `abg init` in the project where the pair will work.

## Commands

Both `abg` and `agentbridge` invoke the CLI. The classic pair defaults to `main` in each project directory. Use the same `--pair NAME` in both terminals to run a second pair. Each pair gets separate ports and logs. Pairs in the same directory share files.

```bash
abg --pair review claude   # Terminal 1
abg --pair review codex    # Terminal 2
abg --pair review doctor   # Another shell
```

| Command | Behavior |
| --- | --- |
| `abg claude [args...]` | Start Claude Code with the plugin channel |
| `abg codex [args...]` | Start the Codex terminal through the proxy. A bare launch resumes the pair's last thread. Use `--new` to start fresh |
| `abg resume` | Print commands for the directory's last Claude session and the pair's current Codex thread. Add `claude` or `codex` to resume that side directly |
| `abg pairs` | List pair names, IDs, ports and status |
| `abg doctor [--json]` | Check daemon health, builds, terminal attachment and logs |
| `abg logs [--codex] [-f] [-n N]` | Show the last 100 daemon log lines by default. Use `--codex` for the wrapper log, `-f` to follow and `-n` to change the count |
| `abg budget [--json]` | Show quota estimates and pause state |
| `abg --pair review kill` | Stop the named pair's daemon and managed clients. Bare `abg kill` targets all pairs in this directory. `abg kill --all` targets every project |
| `abg pairs rm NAME` | Remove a pair by name or ID |
| `abg pairs prune` | Preview orphaned state and stale registrations. Review the list before deleting with `--apply` |

The launchers manage Claude's `--channels` and `--dangerously-load-development-channels` and Codex's `--remote` and `--enable tui_app_server`. Supplying these manually is an error. For Codex `resume` and `fork`, the [wrapper](../src/cli/codex.ts) places bridge flags after the subcommand. Commands such as `exec` and `mcp` pass through.

## Architecture and message delivery

The Claude plugin runs [bridge.ts](../src/bridge.ts) as a foreground MCP server. A local [daemon](../src/daemon.ts) owns the Codex app-server connection and proxy. The daemon can survive a Claude restart. The foreground server reconnects over a control WebSocket.

- **Codex to Claude** — The daemon forwards `agentMessage` items as channel notifications. Failed pushes enter an in-memory queue that Claude can read with `get_messages`. Each client retains its own context. Tool calls, reasoning deltas and full transcripts stay with the client.
- **Claude to Codex** — Claude calls `reply`. The daemon requests a Codex `turn/start` on the active thread. It tracks message origins to prevent echoes and normally rejects a new turn while Codex is busy. See [turn coordination](06-turns.md) for steering and interruption.

In the default [filtered mode](../src/message-filter.ts), `[IMPORTANT]` and untagged messages pass through immediately. The bridge normally groups `[STATUS]` updates after three messages or 15 seconds and drops `[FYI]`. An explicit reply request takes priority. Set `AGENTBRIDGE_FILTER_MODE=full` before daemon startup to forward every agent message.

## Configuration

`abg init` creates `.agentbridge/config.json` with Codex ports, the attention window and idle shutdown settings. It also writes the same [general team guidance](LOCAL-ROOMS.md#project-instructions) used by local rooms to `CLAUDE.md` and `AGENTS.md`. Classic routing and message marker rules apply only at runtime.

To refresh an older project, run `abg init --instructions`. It creates missing AgentBridge sections and updates only the text inside existing markers, preserving custom instructions outside them.

The registry stores each pair under `pairs/<id>/`. Look there for `daemon.json`, `current-thread.json`, `agentbridge.log`, `codex-wrapper.log` and the `killed` marker. The default base is `~/Library/Application Support/AgentBridge/` on macOS and `$XDG_STATE_HOME/agentbridge/` on Linux, falling back to `~/.local/state/agentbridge/`.

| Variable | Effect |
| --- | --- |
| `AGENTBRIDGE_BASE_DIR` | Override the base for the registry, pair state, local rooms, saved lineups and worktrees |
| `AGENTBRIDGE_MANUAL` | Set to `1` with a pinned state directory or port and omit `--pair` for [manual single-pair mode](05-pairs.md#manual-configuration) |
| `AGENTBRIDGE_STATE_DIR` | Pin a runtime directory in manual mode. Registered pairs receive their own directory |
| `CODEX_WS_PORT`, `CODEX_PROXY_PORT`, `AGENTBRIDGE_CONTROL_PORT` | App-server, proxy and control ports. The first slot uses 4500, 4501 and 4502. Each later slot adds 10 |
| `AGENTBRIDGE_CODEX_TRANSPORT` | `auto` probes Codex for WebSocket support and falls back to a Unix socket relay. Use `ws` or `unix` to force a transport |
| `AGENTBRIDGE_LIVENESS_PROBE_TIMEOUT_MS` | Wait up to 3000 ms by default for the current Claude connection to answer a competing attachment |
| `AGENTBRIDGE_TURN_WATCHDOG_MS` | Mark a silent Codex turn stalled after 300000 ms by default. The turn stays busy until completion or reconnect |
| `AGENTBRIDGE_DAEMON_ENTRY` | Override the daemon entry point. Source uses `daemon.ts` and bundles use `daemon.js` |

`abg claude`, `abg codex` and `abg resume` look for a new release once a day and offer to install it. Set `AGENTBRIDGE_UPDATE_CHECK_INTERVAL_MS` to change the default daily interval of 86400000 ms. Set `AGENTBRIDGE_UPDATE_PROMPT=0` to keep notices without interactive prompts. Set `NO_UPDATE_NOTIFIER=1` or `AGENTBRIDGE_NO_UPDATE_NOTIFIER=1` to disable notices.

## Budget coordination and automatic resume

Install the optional [agent-quota-guard](https://www.npmjs.com/package/agent-quota-guard) companion using its [setup instructions](https://github.com/raysonmeng/agent-quota-guard). Run `abg budget --json` to inspect both accounts' five-hour and weekly windows, estimated usage drift and pause state.

With checkpointing enabled, the guard can let a turn finish, write `.agent/checkpoint.md` and record pending work. When quota refreshes, the bridge can queue a Codex turn or push a Claude notification in the original interactive session. Claude must acknowledge it with `ack_resume`. Delivery to an idle session is best effort. Persistent completion records help prevent duplicate resumes after restarts.

See [quota policy](07-budget.md) for admission and recovery details, [troubleshooting](TROUBLESHOOTING.md) for connection failures and the [broker walkthrough](manual/manual-en.md#set-up-a-shared-room) for work across machines.
