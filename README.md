# AgentBridge

Run **Claude Code, Codex, Google Antigravity** or several copies of the same client as one team in one terminal. Each keeps its own interface, tools and permissions. A room gives them one objective, one folder and a way to ask each other for help. You talk to one agent, and it brings in the others.

**[Install it](#install)**, then run `abg start` in your project.

<img src="assets/readme-demo.gif" alt="A room with Claude Code, Codex and Antigravity. The user asks Claude Code to fix ticket SHOP-212. Codex reads the ticket for it and changes the receipt, Claude Code changes the prices, Antigravity reviews, and Claude Code reports the result." width="100%">

*A real session, shortened to 46 seconds. The project and its ticket are made up.*

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/install.sh | sh
```

You need macOS or Linux and at least one of `claude`, `codex` or `agy`, signed in. [The script](install.sh) installs the [latest release](https://github.com/danielguedesb/agent-bridge/releases/latest) as a global [Bun](https://bun.sh) package. If you don't have Bun, it installs that first, which needs `unzip` on Linux.

**Or let your coding agent do it.** Paste this:

> Install AgentBridge for me. Follow "Install" and "For coding agents" in https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/README.md

Don't install it from npm. The package `@raysonmeng/agentbridge` is the original project and has no rooms.

### Coming from the original project?

Remove it first, however you installed it. The first command also closes what is still running.

```bash
curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/uninstall.sh | sh
curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/install.sh | sh
```

Your projects can stay as they are: `abg start` updates their AgentBridge sections. For the [classic pair](docs/CLASSIC-PAIR.md), run `abg init` in the project once more. It sets up the Claude Code plugin again.

### Update

```bash
abg update
```

Agents that are running keep the old version until you restart them.

### Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/uninstall.sh | sh
```

[The script](uninstall.sh) closes every room, then removes AgentBridge and its Claude Code plugin. It finds every copy on your `PATH`: this one, the original, one from npm and a checkout that used `bun link`. If you switch between versions of Node, such as with `nvm`, run it once with each. These stay until you delete them:

- **Room data:** `~/Library/Application Support/AgentBridge` on macOS, `~/.local/state/agentbridge` on Linux. Rooms that you started with `--worktree` keep their working copy there too, so save that work first.
- **Project files:** the section between `AgentBridge:start` and `AgentBridge:end` in `CLAUDE.md` and `AGENTS.md`, and the folder `.agentbridge` if you ran `abg init`.
- **Bun:** if nothing else needs it, delete `~/.bun` and its lines in your shell profile.

## Quick start

```bash
cd /path/to/your-project && abg start
```

1. The first launch opens a room called `main` with every client it finds among `claude`, `codex` and `agy`. The first one starts right away, the others when they get work or when you open them. A client may ask once whether you trust the folder.
2. Press **Enter** to open the first agent and give it a task, for example: *Fix the flaky checkout test. Split the work with the team and have it reviewed.*
3. That agent leads. It assigns work to its teammates and collects the results.
4. Press **Ctrl+G** to see everyone at once. If an agent shows **▲ Needs you**, select it with **↑ ↓** and press **Enter** to answer.
5. Press **Q** on this dashboard to leave. The agents keep working, and `abg start` brings you back.

## Common commands

| To do this | Run |
| --- | --- |
| Open this project's room, or start it | `abg start` |
| Choose the team | `abg start claude codex agy agy` |
| Open another room in this project | `abg start --room review claude codex` |
| Work in a separate branch and folder | `abg start --room release --worktree` |
| Start with a goal | `abg start --room tests --goal "Fix the flaky tests" claude codex` |
| See what a start would do, without doing it | `abg start --room review --plan` |
| Add one more agent | `abg add --room review agy` |
| Look at your rooms without starting anything | `abg attach` |
| Print who does what, as JSON | `abg team --room review` |
| Stop a room's agents | `abg stop --room review` |
| List rooms, including closed ones | `abg pairs` |

- **Which room:** without `--room`, a command normally uses `main`. Name the room if you have several.
- **Starting again** adds only the agents that are missing. Each client continues its linked chat if that chat [still exists](docs/LOCAL-ROOMS.md#reopen-a-conversation).
- **Stopping** keeps the files, the lineup and the goal. Assignments and unread mail of the stopped agents are lost.

### Keys

| On the dashboard | What it does |
| --- | --- |
| **↑ ↓** and **← →** | Choose an agent and a room. A click works too |
| **Enter** or a double click | Open the agent, or start it if it is stopped. If all are stopped, choose which to start |
| **N** / **+** | New room / add an agent |
| **G** | Set a new objective. This clears assignments and unread mail |
| **P** | Limit the agent to its own permissions, or lift that limit |
| **X** | Stop the agent, after you confirm. If it is already stopped, remove it |
| **C** | Close an agent, a room, a project or everything |
| **?** / **Q** | All shortcuts / leave and keep the agents running |

| Inside a room | What it does |
| --- | --- |
| **Ctrl+G** | Back to the dashboard |
| **Ctrl+S** / **Ctrl+A** | Next / previous agent |
| **F7** | Full screen on and off. In full screen, Ctrl+S and Ctrl+A go to the client |
| **Ctrl+Q** | Close menu |

## What to ask for

Say it to any agent in your own words.

| Ask for example | What happens |
| --- | --- |
| "Have the team review this change." | Each free teammate reviews on its own. The driver checks every finding and gives you one verdict |
| "Get proposals from the team for the new cache." | Teammates propose before they see each other's ideas. You get one recommendation and decide |
| "Catch me up on this room." | What needs you, what is done, what is in progress and what is blocked |
| "Fix PAY-212." | If only a teammate can read your tickets, the agent asks that teammate for this one |

The first three are [room skills](docs/LOCAL-ROOMS.md#room-skills). The last one works because agents [list what they have](docs/LOCAL-ROOMS.md#use-what-a-teammate-has). Connectors and logins stay with the agent that has them.

## Good to know

- **Shared files:** agents in a room work in the same folder, and so do rooms in the same checkout. Use `--worktree` to keep a room's changes apart.
- **Permissions:** each client keeps its own. `AGENTBRIDGE_SAFE=0 abg start` asks for full access for every Claude Code, Codex and Antigravity agent it starts, except those that you limited with **P** or `--safe`. Some prompts can remain. Use it only in a folder you trust.
- **Quota:** assignments and replies can start turns, also while you are away. A review by the whole team uses the quota of each agent in it.
- **Project files:** `abg start` adds an AgentBridge section to `CLAUDE.md` and `AGENTS.md` and keeps it up to date. Use `--no-instructions` to skip this.

## For coding agents

Facts for an LLM that installs, runs or explains AgentBridge.

**Are you in a room already?** If `AGENTBRIDGE_TEAM_SESSION` is set, call `team_status` or run `abg team`. If the answer has `self`, you are that member: use the tools below, read your inbox and don't start other clients. Inside a room, leave out `--room`.

**To install it and open a room for the user:**

1. Remember the user's project folder. If `command -v abg || command -v agentbridge` finds something, ask before you replace it. An `abg --version` below 0.2.0 is the original project or an old checkout. Remove it first with the command under "Uninstall".
2. Run the command under "Install". It prints the version that it installs, and its last lines say what is left to do. In the same shell you may need `export PATH="$HOME/.bun/bin:$PATH"`. Then `abg --version` must print that version. If it doesn't, another `abg` comes first in `PATH`.
3. Go back to the project folder and run `abg start --plan`. It prints JSON, creates no room and starts no client. Check `cwd`, and tell the user what would start: `clients` is the whole team, `launch` the agents that are missing now.
4. Ask the user to run `abg start` in their own terminal. The dashboard and the first trust and login prompts need a person. If the user wants you to start it, make sure that `AGENTBRIDGE_SAFE` isn't set to `0`, run `abg start --detach` and tell them to open it with `abg attach`.

**Ask the user first** before each of these:

- `abg stop` and `abg kill` end running work. `abg kill` stops the rooms and classic pairs that belong to the current folder. `abg kill all` stops those of every folder. Clients that you started in their own terminals keep running.
- The command under "Uninstall" closes every room and removes every copy of AgentBridge.
- `bun run install:global` in a checkout does the same as `abg kill all` at the end. For an update, use `abg update`. It stops nothing.
- `AGENTBRIDGE_SAFE=0` asks for full access, so most approval prompts disappear.

**Words:** a *room* has one objective and one folder. An *agent* or *unit* is one client session with an ID such as `codex` or `agy-2`. The *driver* leads and is the only one who assigns work. *Workers* edit the paths they are assigned, and *reviewers* only read.

| Tool | In the shell, inside a room | Use |
| --- | --- | --- |
| `team_status` | `abg team` | Goal, driver, agents and what they offer |
| `team_inbox` | `abg team inbox` | Read your mail. Repeat until it is empty |
| `team_claim` | `abg team claim "GOAL"` | Lead the task that the user gave you |
| `team_assign` | `abg team assign codex worker "TASK" src/a.ts` | Give work to a teammate, and start it if needed |
| `team_send` | `abg team send codex "TEXT"` | Ask or answer a teammate |
| `team_update` | `abg team update "TEXT"` | Report your status |
| `team_update` | `abg team capabilities "Linear: read issues"` | List what teammates may lack |
| `team_skill` | `abg team skill panel` | Read the steps for a review, proposals or a catch-up |

[Local rooms](docs/LOCAL-ROOMS.md) is the full reference, with [other clients](docs/LOCAL-ROOMS.md#other-clients-and-separate-terminals), [message delivery](docs/LOCAL-ROOMS.md#when-clients-start) and [worktrees and permissions](docs/LOCAL-ROOMS.md#working-copies-and-permissions).

## Project

[Documentation](docs/README.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Classic Claude Code and Codex pair](docs/CLASSIC-PAIR.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

A fork of [raysonmeng/agent-bridge](https://github.com/raysonmeng/agent-bridge), which introduced the Claude Code and Codex bridge. This fork adds rooms for several clients and the terminal dashboard.
