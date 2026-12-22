# AgentBridge

Run **Claude Code, Codex, Google Antigravity** or several copies of the same client in one terminal. Each keeps its native interface, tools, permissions and subagents. A room gives them one goal, a shared folder and a way to ask each other for help.

<img src="assets/readme-demo.gif" alt="Claude Code plans a room recap CLI, Codex builds the parser and Antigravity writes the Markdown and JSON renderers" width="100%">

*A live session replayed in the current UI. Codex validates input, Antigravity renders reports and Claude Code integrates the CLI. [How we recorded it](docs/demo/RECORDING.md).*

## Quick start

On macOS or Linux, install [Bun](https://bun.sh) 1.3.11 or newer and sign in to the clients you want to use. From this checkout, build the CLI and set an alias for your current shell.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run build:cli
alias abg="$PWD/dist/cli.js"
```

In your project, run **`abg start`**. The first launch opens the `main` room with whichever of `claude`, `codex` and `agy` are installed. Press **Enter** and describe the task to the first client.

The demo uses `AGENTBRIDGE_SAFE=0` to request full permissions in a disposable project. Plain `abg start` keeps each client's native permissions.

## Using a room

Press **N** to create a room or **R** to [rename one](docs/LOCAL-ROOMS.md#rename-a-room). Select a room and agent by clicking or using **← →** and **↑ ↓**. Press **Enter** or double-click to open the agent or confirm the lineup for a stopped room. **L** sets an [agent label](docs/LOCAL-ROOMS.md#agent-labels).

Click a sidebar name or press **Ctrl+S** for the next agent and **Ctrl+A** for the previous one. In full screen (**F7**) or with one interactive agent, both keys go to the client. Click **←** or press **Ctrl+G** to return to the dashboard.

On the dashboard, **?** shows shortcuts and **X** stops one agent.

- **Q Detach** exits the dashboard and leaves agents running.
- **C Close…** opens the [close menu](docs/LOCAL-ROOMS.md#close-or-forget). Choose **Agent** to stop one agent, or **Room**, **Project** or **All** to stop managed agents and hide those rooms. The dashboard stays open. **×** in a row opens the same menu.

**Ctrl+Q** opens the same menu from inside an agent. Click **×** beside a room or project to preselect it.

```bash
abg start --room tests claude codex agy  # Save a new room automatically
abg add --room tests agy                 # Add agy-2, or press + on the dashboard
abg start --room tests                   # Reopen the room with all four clients
abg stop --room tests                    # Stop its processes and keep the work
```

Run the same `abg start` command after an IDE restart. It reconnects to running clients and adds only missing copies. After a stop or reboot, Claude Code, Codex and agy can [reopen their own saved chats](docs/LOCAL-ROOMS.md#reopen-a-conversation). Other clients start fresh. The room keeps its files, lineup and goal.

Give one agent the task. It coordinates workers, requests read-only reviews and collects the results. AgentBridge [wakes the built-in clients](docs/LOCAL-ROOMS.md#when-clients-start) for assignments, replies and follow-ups, even with the dashboard detached. It reminds an agent again if mail stays unread and shows you when delivery is stuck. You still handle native trust and permission prompts.

New rooms start in your current directory. Rooms in the same checkout share uncommitted changes and branch switches. For an isolated branch and worktree, run `abg start --room release --worktree`. Existing rooms reopen where you left them.

AgentBridge adds [team instructions](docs/LOCAL-ROOMS.md#project-instructions) to `CLAUDE.md` and `AGENTS.md` in the room automatically. Use `--no-instructions` to skip this step.

[Local rooms and other clients](docs/LOCAL-ROOMS.md) · [Classic pair](docs/CLASSIC-PAIR.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)

## Project

A fork of [raysonmeng/agent-bridge](https://github.com/raysonmeng/agent-bridge), which introduced the Claude Code and Codex bridge. This fork adds multi-client rooms and a terminal dashboard.

[Source](https://github.com/danielguedesb/agent-bridge) · [Documentation](docs/README.md) · [MIT license](LICENSE)
