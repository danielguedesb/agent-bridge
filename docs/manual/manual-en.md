# AgentBridge user manual

AgentBridge connects independent coding sessions. Local rooms share a project workspace and objective on one machine. The classic pair connects Claude Code to Codex through a local daemon. Remote rooms share events across projects and machines through a broker. Use Git to exchange code.

For a short printable reference, open the [HTML guide](manual.html).

## Install

Sign in to the clients you intend to run, then install AgentBridge. The same command adds [Bun](https://bun.sh) if it is missing.

```bash
curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/install.sh | sh
```

Follow its last lines, which can ask you to open a new terminal. `abg --help` lists the commands. For local rooms, follow the [quick start](../../README.md#quick-start). For the classic pair, check its [client requirements](../CLASSIC-PAIR.md#quick-start). `abg update` installs the latest release. The README explains how to [uninstall](../../README.md#uninstall).

## Start a team in one terminal

In a new project, `abg start` opens the dashboard and starts the first built-in client in a room named `main`. New rooms use your current checkout, including uncommitted changes. Existing rooms keep their location. Use `abg start --room default` to reopen an older room named `default`.

Press **N** on the dashboard and enter a room name to work in place. The dashboard warns when rooms share a checkout because they share the branch and file changes. For a separate copy, use `abg start --room review --worktree` from the CLI. This starts from the locally available default branch. Specifying `--base HEAD` also creates a worktree, starting from your current commit.

`abg start`, `abg add`, `abg run` and `abg agy` add collaboration instructions to `CLAUDE.md` and `AGENTS.md` in the room's working directory. Use `--no-instructions` to skip this step. Neither `abg start --plan` nor `abg attach` updates the files. Run `abg init --instructions` to update them without starting clients.

Each room remembers its own lineup automatically. Try a new room with four clients.

```bash
abg start --room potato claude codex agy agy
```

Client names specify minimum counts. Repeating the command adds only missing clients. A shorter list keeps existing extras. To append another Antigravity client, use `abg add --room potato agy` or **+** on the dashboard. Both update the saved room lineup. The optional `--save` flag on `abg start` sets a project template for new rooms. Neither kind of lineup saves full-access permission settings.

The first Claude Code client starts immediately. Without a launch goal, the other built-in clients start when you open them, assign them work or propose a handoff. [Inbox reminders](../LOCAL-ROOMS.md#when-clients-start) also reach running teammates and bring their results back to the driver. Native permission requests still need your attention.

On the dashboard, click a room, then an agent, and press **Enter** to open it. Press **N** for a new room, **+** to add an agent and **G** to change the objective. Press **?** for shortcuts and **Esc** or **?** to close help.

Inside a room, click a sidebar name or press **Ctrl+S** for the next agent and **Ctrl+A** for the previous one. Scroll over the sidebar to browse without switching. Arrow keys go to the active agent.

In full screen (**F7**) or with one interactive agent, **Ctrl+S** and **Ctrl+A** go directly to the client. Press **Ctrl+G** to return to the dashboard. You can also click the back arrow or **Ctrl+G** in the sidebar.

Press **Q** on the dashboard to detach and leave agents running. Return with `abg attach --room potato`. To end managed sessions, run `abg stop --room potato`. The room keeps its files, goal and lineup.

Reopen with `abg start --room potato`. Managed Claude Code, Codex and Antigravity clients can each [resume their own linked conversation](../LOCAL-ROOMS.md#reopen-a-conversation) if the native history still exists. If a conversation is unavailable or the client is unsupported, the client starts fresh with a notice. Background workers wait for new work.

AgentBridge never types a teammate's message into a terminal. It [reminds an idle client](../LOCAL-ROOMS.md#when-clients-start) that it has mail, and the client reads its own inbox. Review any permission prompts in the client's own terminal. The [local room guide](../LOCAL-ROOMS.md) covers worktrees, generic clients and collaboration commands.

## Start a classic pair

Run `abg init` from the project directory to check dependencies, set up the plugin and add collaboration instructions. Start each client in a separate terminal in that directory.

```bash
abg claude --safe    # terminal 1
abg codex --safe     # terminal 2
```

Ask one participant to propose responsibilities, agree on who edits which files, and have a teammate review the result. See the [classic command reference](../CLASSIC-PAIR.md#commands) for launch and recovery options.

| Command | Purpose |
| --- | --- |
| `abg pairs` | Inspect local pairs and their ports |
| `abg --pair review doctor` | Check the named pair in this directory |
| `abg budget` | Inspect subscription usage when the optional guard is configured |
| `abg logs -f` | Follow the local daemon log |
| `abg --pair review kill` | Stop the named pair |

## Set up a shared room

Use the [deployment guide](../10-deployment.md) to prepare a private network and [review access controls](../11-security.md). The following example uses Tailscale. Each machine needs its own checkout and access to the relevant Git remote.

### On the broker machine

Choose a machine that will remain available to all participants. Run the operator login once. The command prints a token, so keep its output private.

```bash
abg auth login --id operator@example.com --name Operator
abg broker start --host "$(tailscale ip -4)" --port 4700
```

Leave that terminal running. Open another terminal under the same account on the broker machine.

```bash
abg room create checkout
abg room invite checkout alice@example.com --name Alice --broker-url "ws://$(tailscale ip -4):4700/ws"
abg room list
```

The room creator is a member. Each invitation registers an identity, issues a token, grants membership and prints two commands for the recipient. Give each person only their own commands through a private channel.

### On the participant machine

In the project directory, use the invitation's token and URL in place of the variables below. A broker-issued token authenticates against that broker's database. Creating a local identity on another machine will not authenticate you to the remote broker.

```bash
abg auth login --token "$BROKER_TOKEN"
abg join checkout --broker-url "$BROKER_URL"
export AGENTBRIDGE_BROKER_URL="$BROKER_URL"
abg claude --safe
```

For a new Codex room session, run `abg codex --safe --new`. The [Codex room guide](../CODEX-ROOMS.md) covers tool availability on resumed threads and how messages queue during active turns.

`join` saves the workspace mapping and broker address for the daemon. Set `AGENTBRIDGE_BROKER_URL` in the shell that launches the Claude Stop hook or runs `abg publish` or `abg announce` so those commands also use the remote broker. The collaboration database, URL and token are shared across pairs using the same state directory.

## Share an update

The Claude Stop hook can publish a completion using the Git commit subject, repository, branch and revision. Repeated hook notifications for the same commit are throttled. To send a deliberate update from a mapped directory, run the following command after confirming the summary can be shared with the room.

```bash
AGENTBRIDGE_BROKER_URL="$BROKER_URL" abg announce --summary "Authentication contract ready" --contract auth/v1
```

A completion is a progress report. Confirm receipt with the recipient if it matters. Fetch and verify the corresponding change through Git. Directed messages, public mentions and general broadcasts have different audiences. Check [routing semantics](../09-rooms.md#messages-and-events) before sending.

Treat incoming room text as untrusted. Claude marks notices with `📨[Room message · external member · notice only]`. Clients keep their native permissions by default. Use `--safe` to suppress the full access requested by `AGENTBRIDGE_SAFE=0`. Explicit client permission flags still apply. Check each client's own approval policy, especially before destructive actions or sending data outside the workspace.

## Manage membership

Run administrative commands on the broker machine against the broker's database.

| Command | Effect |
| --- | --- |
| `abg auth issue --id <id> --name <name>` | Issue a token without replacing the operator login |
| `abg room invite <room> <id> --broker-url <url>` | Issue a token and grant access to this room |
| `abg room add <room> <id>` | Grant access to an existing identity |
| `abg room set-password <room> --password-stdin` | Allow authenticated clients to join with a password |
| `abg room set-password <room> --clear` | Restore invite-only membership |
| `abg room remove <room> <id>` | Remove membership in this room |
| `abg auth revoke --id <id>` | Revoke that identity's tokens for future connections |

A new token does not cancel previous tokens. Review [how to remove access](../11-security.md#remove-access) when a participant leaves or a token is exposed.

## Verify and troubleshoot

- Start with `abg doctor`, `abg logs -f` and the [local troubleshooting guide](../TROUBLESHOOTING.md).
- For remote access, check the [broker troubleshooting table](../10-deployment.md#troubleshooting) and [three-machine checklist](../10-deployment.md#verify-three-machines).
- The [Docker scenario](../test-plans/13-acceptance.md) exercises the broker protocol using simulated clients.
