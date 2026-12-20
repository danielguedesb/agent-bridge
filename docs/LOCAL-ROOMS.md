# Local rooms

A room belongs to a project and has one objective. Everyone in the room works in the same directory. The dashboard lists rooms across projects on this machine. Joining a local team does not start a remote broker.

## First launch

Follow the [quick start](../README.md#quick-start) to build the CLI. In your project, run `abg start` or name a room and its clients.

```bash
abg start
abg start --room potato claude codex agy agy
abg start --room review --worktree
abg start --room tests --base HEAD --background codex agy
```

In a new project, `abg start` opens a room called `main` and starts the first built-in client **in your current checkout**. Your branch stays selected and clients see your uncommitted changes. AgentBridge adds [collaboration instructions](#project-instructions) to `CLAUDE.md` and `AGENTS.md` there. Use `--no-instructions` to skip this step.

Rooms in the same checkout share a branch and file changes. For a separate copy, [create a Git worktree](#working-copies-and-permissions) with `--worktree`. Existing rooms keep their original locations, including worktrees created by older releases. Use `abg start --room default` to reopen a room named `default`.

## Room lineups

Each room automatically remembers its managed clients, their IDs and whether each runs interactively or in the background. Client names in `abg start` specify **minimum counts**. AgentBridge adds only missing clients and keeps any extras. Each member has its own inbox and private conversation.

| Command | Result when run in order |
| --- | --- |
| `abg start --room potato claude codex agy agy` | A new room has `claude`, `codex`, `agy` and `agy-2` |
| Repeat the same command | The room still has four members |
| `abg start --room potato agy` | The shorter list keeps all four |
| `abg add --room potato agy` | Append a third Antigravity client, `agy-3`, to the room and its saved lineup |
| `abg start --room potato` | Reopen this room with its saved lineup |

Use **+** on the dashboard for the same behavior as `abg add`. Each use appends another client, even if a matching client is running. To preview changes without launching anything, use `abg start --room potato --plan`. The output lists the lineup under `clients` and the missing member IDs under `launch`.

For **new rooms** without an explicit lineup, AgentBridge uses the project's template or detects installed clients among `claude`, `codex` and `agy`. Set the template with `abg start --room checkout claude claude codex --save`. The optional `--save` flag copies the names you supplied into the template. Other rooms keep their lineups. Neither room lineups nor project templates store full-access permission settings.

### When clients start

In a new `potato` room with the four clients above, Claude Code starts immediately. The others appear in the sidebar and start when you open them, the driver assigns a task or the driver proposes a handoff. Use `team_assign` to start work on an unopened client. Ordinary messages wait in its inbox until it starts.

Once running, each managed Claude Code, Codex or agy session watches its own inbox, even when you detach. New messages can start a turn and use provider quota. The driver receives results the same way as the reviewers receive assignments. Opening a terminal, switching agents or resuming a saved chat keeps delivery active. In these sessions `team_status` shows `reminders: true`, so an agent that is only waiting for a teammate ends its turn instead of polling its inbox.

- A new client can receive a fixed inbox reminder as its launch prompt. Claude Code uses its native `asyncRewake` hooks for later reminders. It subscribes again at each prompt and at the end of each turn, so it keeps listening after you interrupt it and send another prompt.
- For Codex and agy, AgentBridge waits for a recognized, empty prompt. It pastes a fixed reminder and checks the exact text before pressing Enter. Typing or resizing cancels submission. If that leaves the reminder in the prompt, AgentBridge submits it after five seconds without input. It never clears a prompt or submits text that you changed. Peer text stays in the inbox until the agent reads it.
- One reminder can cover multiple messages. Unread mail gets one reminder. If the agent finishes without reading it, AgentBridge reminds it again after 30 seconds and once more after two minutes, then stops. New mail or a partly read inbox starts over.
- A unit receives at most eight reminders in ten minutes. This bounds the quota that two agents can spend replying to each other.

The dashboard marks a unit with `!` and gives the reason when delivery needs your attention.

| Delivery status | Meaning |
|---|---|
| `waiting 3m: 2 unread, …` | The unit has been busy, interrupted or holding a draft for that long, or its prompt was not recognized. Delivery continues by itself. |
| `stalled: 2 unread after 3 reminders` | The unit was reminded three times and did not read its inbox. Open it. New mail starts a new round. |
| `paused: 8 reminders in 10 min` | The reminder limit was reached. Delivery resumes by itself. |

This behavior applies to new interactive `claude`, `codex` and `agy` teammates when you omit `--goal`. Clients with [linked conversations](#reopen-a-conversation) can resume immediately. In a new room, `--goal "Fix checkout"` makes the first client the driver and starts the interactive built-ins with initial prompts. A saved goal alone starts no work. Other executables and `abg run` start immediately. Use [background workers](#background-workers) to run noninteractive turns on new messages.

## Using one terminal

### On the dashboard

Click a room, then click an agent to select it. Press **Enter** to open that agent. With the keyboard, use **← →** or **Tab** to change rooms and **↑ ↓** to select an agent. Press **?** for shortcuts and **?** or **Esc** to close help.

The footer shows clickable actions as space allows. Click **N New room** and enter a name to start a room in the selected project's checkout. If you run `abg attach` before creating any rooms, **N** uses your current directory. Click **+ Add agent** and enter a client executable such as `agy` at the **Agent command** prompt. Use **G Goal** to change the objective. The keys work even when their labels are hidden. Use **Esc** to cancel a prompt. To create a separate worktree, use the CLI.

Press **X** to stop the selected managed agent. It keeps its place in the saved lineup. To reopen a stopped room, select it and press **Enter**. Confirm the suggested lineup or edit it before confirming. Open an external client in its own terminal.

### Rename a room

Select an active or stopped room on the dashboard. Press **R**, type the new name and press **Enter**. AgentBridge rejects names already in use in that project.

Use the new name with `--room` immediately. The old name becomes available for a new room and never acts as an alias. Renaming preserves live sessions, saved chats, agents and their IDs. The files, Git branch and working directory stay unchanged.

### Agent labels

On the dashboard, select an agent launched by `abg start` or `abg add`. Press **L**, type a label and press **Enter**. Press **L** again to edit it. To clear it, erase the text and press **Enter**.

The sidebar uses the label. The dashboard shows it alongside the original ID. Labels belong to one room and survive a stop and restart. If you label `agy-2` as `Parser`, teammates still use `agy-2` for messages and assignments.

For a separate terminal, `abg run --room main --name parser agy` sets the actual messaging ID to `parser`.

### Inside a room

Click an interactive agent's name in the left sidebar to switch directly to its shell on the right. For a long list, scroll the mouse wheel over the sidebar to browse while keeping the current agent active. The header and return control stay in place. Arrow keys go to the active agent.

To return to the dashboard, click the back arrow beside the project and room name at the top left, click **Ctrl+G** at the bottom of the sidebar or press **Ctrl+G**. The keyboard shortcut also works in a narrow terminal or full screen when the sidebar is hidden.

| Key | Inside a room |
| --- | --- |
| **Ctrl+S** or **Ctrl+]** | Switch to the next interactive agent |
| **Ctrl+A** | Switch to the previous interactive agent |
| **F7** | Hide the sidebar and use the full native terminal. Press again to restore the sidebar |
| **Ctrl+G** | Return to the dashboard |
| **Ctrl+G** twice | Send Ctrl+G to the agent |
| **Ctrl+Q** | Open the [close menu](#close-or-forget). Press **Ctrl+Q** again to send it to the agent |

In full screen (**F7**) or with only one interactive agent, **Ctrl+S** and **Ctrl+A** go directly to the client. **Ctrl+G** still returns to the dashboard.

In Claude Code and Codex, **Ctrl+S**, **Ctrl+A** or **Ctrl+]** pressed within three seconds after **Ctrl+X** also goes to the client, so a native chord such as **Ctrl+X Ctrl+S** in Claude Code works beside the sidebar. Three seconds is how long Claude Code waits for the second key. **Ctrl+G**, **Ctrl+Q** and **F7** keep their room function.

#### Scroll and select

Beside the sidebar the room takes the place of your terminal's own scrollback and selection, because it needs the mouse for the sidebar.

Over an agent's terminal the mouse wheel or a trackpad swipe scrolls its output, including what it printed before you opened it. The **Up** and **Down** keys stay with the client's prompt. Typing returns to the prompt. AgentBridge sets no limit of its own on how far back you can scroll: what a client prints stays until that client clears it. To bound memory, each agent keeps at most 100,000 lines, at about 3 KB a line. A view opens with the last 1,000 lines and loads the older ones when you scroll to their top.

Press and slide to select text. Releasing the button copies it to the clipboard, because your terminal's own copy shortcut can't see this selection. A double press selects a word and a triple press a line. Typing or a plain click removes the selection, and so does a client that clears its history or opens a full-screen program. Copying uses `pbcopy` on macOS and `wl-copy`, `xclip` or `xsel` elsewhere. Without one of them the room sends the text to your terminal as OSC 52, which iTerm2, kitty, WezTerm and others accept. To use your terminal's own selection instead, hold its bypass key while you drag: **Fn** in Terminal.app, **Shift** in JetBrains IDEs and most Linux terminals, **Option** in iTerm2.

A client that tracks the mouse itself, such as Codex, receives the wheel and the drag instead and scrolls and selects its own way. A client on its alternate screen has no history to scroll.

Full screen (**F7**) has no history and no selection of its own: the room stays on the host terminal's alternate screen, where most terminals turn the wheel into arrow keys. Press **F7** again to scroll back.

The room trusts what your terminal reports: each wheel report scrolls three lines, in any terminal. Some terminals also send arrow keys for a wheel turn. The room keeps arrow keys that arrive within 50 ms of a wheel report away from the client's prompt. A terminal that reports the wheel incorrectly scrolls incorrectly, as it does in any full-screen program that uses the mouse. JetBrains terminals before 2025.3 do so for a trackpad swipe on macOS: a movement of less than a line reads as wheel up, so a swipe can move unevenly or the wrong way. Version 2025.3 fixes this in the terminal.

### Detach or stop

**Q Detach** exits the dashboard and leaves all agents running. From inside an agent, press **Ctrl+G** first. Return with `abg start --room potato`, or use `abg attach --room potato` to connect without starting missing clients. To start without opening the dashboard, use `abg start --room potato --detach`. A detached launch or a launch without a terminal returns JSON.

From a shell, `abg stop --room potato` stops the room's managed agents and leaves the room visible on the dashboard. Other rooms and clients in independent terminals keep running. Exiting a client ends its membership and clears its pending messages.

While a client runs, AgentBridge keeps its screen in memory and redraws it on attachment. A private local socket carries keyboard input and resize events. Attaching from a second dashboard moves input control to that viewer. A client may record its own session on disk.

### Close or forget

Choose **C Close…** on the dashboard. **Ctrl+Q** opens the same menu from the dashboard, an agent, full screen, a prompt or help. Clicking **×** beside a room or project in the sidebar opens the menu with that choice selected.

| Choice | Rooms to close |
| --- | --- |
| **Room** | The selected room |
| **Project** | All open rooms in that project |
| **All** | All open rooms across every local project |

Use **↑ ↓** or click a choice, then press **Enter** to confirm. **Esc** cancels and returns you to the previous screen.

Closing stops managed agents and hides the rooms from the sidebar. The dashboard stays open. Each room keeps its lineup, labels, goal, files and saved conversation links. Run `abg pairs` to list registered rooms, including closed ones. From the project, run `abg start --room potato` to reopen just `potato`, or `abg start` for `main`. Reopening a room won't restart tasks.

An interactive `abg attach --room potato` tells you how to reopen a closed room. Starting an agent with `abg add`, `abg run` or a standalone `abg team mcp` connection also brings that room back.

To **forget a room permanently**, select it on the dashboard and press **Delete** (**Fn+Delete** on most Macs), then **Enter** to confirm. This stops managed agents and removes the room's saved AgentBridge data. Project files, native chat histories and Git branches stay intact. AgentBridge refuses to forget a room while its managed worktree still exists.

If a room has external agents, exit those clients in their own terminals before closing or forgetting the room.

### Reopen a conversation

Run `abg start --room potato` again. Each saved member can resume its own linked conversation if the client still has that history. Even `agy` and `agy-2` keep separate links. No extra setup is required.

| Managed interactive client | How AgentBridge gets the conversation ID |
| --- | --- |
| Claude Code | Starts with a unique [`--session-id`](https://code.claude.com/docs/en/cli-reference). When hooks are enabled, [SessionStart](https://code.claude.com/docs/en/hooks#sessionstart) follows `/clear` and `/resume`. [SessionEnd](https://code.claude.com/docs/en/hooks#sessionend) checks the foreground client's final chat, including a switch with `/branch`. The hooks last for one launch |
| Codex | Reads the root [`sessionId` from a team MCP call](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/mcp_tool_call.rs#L1703-L1721) such as `team_status`. Older chats and chats that never called a team tool may have no link |
| Antigravity (`agy`) | Reads `conversation_id` from a [terminal title command](https://antigravity.google/docs/cli/title/). A process-only `--settings` override temporarily replaces any custom title and installs no hooks on disk |

**Fresh chat** means AgentBridge couldn't verify the exact saved chat at launch. An unused terminal may have no saved history yet. If Claude Code still has the conversation, open that agent and use `/resume` to select it. AgentBridge never picks the latest chat by date, replays old tasks or saves permission flags. Manual `abg run` sessions and [classic pairs](CLASSIC-PAIR.md) keep their own launch behavior.

## Roles and mail

A work unit is one client in the room. A harness may use its own subagents. They stay under their parent, inherit its scope and review restrictions, and report back to it. Only the parent handles the room inbox and reports to peers. No recursive delegation or automatic recruitment of extra clients is needed.

The agent receiving the request claims the goal. The driver plans, assigns distinct paths to itself and workers based on reported capabilities, checks the results and asks for independent review when useful. Reviewers read and report severity, evidence and suggested corrections. Only the driver edits during a review. Stop after at most two correction cycles, when only nitpicks remain or when disagreement persists. Report unresolved concerns to the operator.

The driver proposes a handoff with `team_handoff` and stays responsible until the successor calls `team_accept`. The operator can override the driver directly with **D** on the dashboard. Use **G** to change the objective. Both actions are also available from an operator shell.

```bash
abg team --room checkout
abg team --room checkout driver claude-2
abg team --room checkout goal "Fix payment retries"
```

Changing the objective clears existing assignments, progress and pending handoffs. The inbox survives, so verify old messages against the current goal. Always check status and drain the inbox before editing and before finishing. While waiting for a peer, use a bounded inbox wait and continue any independent work.

| MCP tool | Command inside a client shell |
| --- | --- |
| `team_status` | `abg team` |
| `team_claim` | `abg team claim "Fix payment retries"` |
| `team_update` | `abg team capabilities testing typescript` or `abg team update "Testing"` |
| `team_assign` | `abg team assign codex worker "Handle retries" src/retry.ts` |
| `team_assign` | `abg team assign claude-2 reviewer "Check error paths" src` |
| `team_send` | `abg team send claude "Tests passed"` |
| `team_inbox` | `abg team inbox 15` |
| `team_handoff` | `abg team handoff codex "Continue with the reproduction"` |
| `team_accept` | `abg team accept` |

Send to an exact ID or use `all` for all other live members. Assignments notify their recipients. The inbox holds 100 messages per recipient, returns up to 20 at a time and can wait up to 30 seconds. A full inbox rejects the whole delivery.

If two workers would own overlapping paths in the same room, the driver gets `assigned: null` and the conflicting paths. The original assignments stay in place. Divide the paths and retry. Reviewers can read a worker's files. The bridge checks declared paths, while clients retain their native filesystem access.

If a login shell finds an older installation of `abg`, run `"$AGENTBRIDGE_CLI" team` inside the client to use the room's executable.

**If an unread count stays put**, read the [delivery status](#when-clients-start) next to it. Click the agent's name and check for a login, trust request, permission prompt, menu or draft. Handle native approvals yourself. A narrow window, a changed prompt layout or disabled hooks can prevent automatic delivery. In that case, widen the terminal or ask the agent to check its inbox. Custom executables and standalone `abg run` sessions manage their own inbox checks.

## Project instructions

`CLAUDE.md` and `AGENTS.md` contain the same general guidance for coordinating work across clients. The [classic pair](CLASSIC-PAIR.md#configuration) receives its message routing rules only at runtime.

When launching clients, `abg start`, `abg add`, `abg run` and `abg agy` create or refresh the AgentBridge sections in the room's working directory. These changes can appear in `git status`.

Use `abg start --no-instructions` or `abg run --no-instructions codex` to skip updates for that launch. Existing instructions remain in place. Neither `abg start --plan` nor `abg attach` updates the files.

Run `abg init --instructions` to refresh both files without launching clients or installing a plugin. It creates missing sections and replaces only the text between `<!-- AgentBridge:start -->` and `<!-- AgentBridge:end -->` in existing sections. Keep custom rules outside the markers. AgentBridge skips malformed blocks and reports which files need attention.

| Client | Where it gets the rules |
| --- | --- |
| Claude Code | `CLAUDE.md`, plus launch instructions and team MCP tools |
| Codex | `AGENTS.md` and the team MCP server |
| Google Antigravity (`agy`) | [Antigravity reads `AGENTS.md`](https://antigravity.google/docs/rules/) alongside its own workspace rules. AgentBridge leaves `GEMINI.md` alone. |
| Other clients | `AGENTS.md` if supported, the team MCP server, or `AGENTBRIDGE_TEAM_INSTRUCTIONS` for shell integrations |

## Other clients and separate terminals

Use `abg run` once per terminal to join a room and keep your own terminal emulator. An external client can count toward a request while connected. Its launch command stays outside the saved room lineup. Put bridge options before the executable and native options after it.

```bash
abg run --room checkout --name tests codex
abg run --room checkout --name audit claude
abg run --room checkout my-client --model my-model
```

- Claude Code and Codex receive a launch-local stdio MCP server. The classic pair remains available through `abg claude` and `abg codex`. Its proxy, message markers, budget handling and push channel are specific to that workflow.
- Google Antigravity in a room receives the same MCP server. agy has no launch option for one, so AgentBridge stages a plugin in a private temporary folder and adds that folder with `--add-dir`. Your project and your agy settings stay unchanged. agy's terminal sandbox blocks `abg` and asks you before each command, so agy collaborates through the team tools instead.
- A standalone `abg run agy` uses the shell commands above. `abg agy` is a shortcut for `abg run agy`. With an explicit goal, the [Antigravity CLI](https://antigravity.google/docs/cli/reference/) receives an interactive prompt. Native arguments in `abg run` take priority over an initial prompt. If you skip project instructions, ask agy to run `abg team` and `abg team inbox` before starting work.
- Any executable can open a terminal. To collaborate, it needs shell access to `abg team` or a stdio MCP server. For a shell-capable harness, ask it to run `abg team`, check `abg team inbox` and follow the instructions in `AGENTBRIDGE_TEAM_INSTRUCTIONS`. For an MCP-capable harness started by the bridge, configure the command `abg` with arguments `["team", "mcp"]` and inherit its team session environment. No extra unit is created.
- To connect a standalone MCP client, use `abg team --room checkout mcp audit my-client` from the room's working directory. A new standalone MCP room works in place because a server cannot move its caller into a different directory. Each standalone connection needs a distinct ID.

## Background workers

Use `--background` to keep the first client interactive and make subsequent Claude Code, Codex or agy clients available on demand. Each worker handles one native noninteractive turn at a time. After a restart, it waits for a new assignment or message before resuming its linked conversation. A worker that cannot authenticate or needs a permission prompt may need to be reopened interactively.

For a larger team, send work directly to the intended members. A broadcast can start every background worker and consume provider quota.

## Working copies and permissions

`abg start`, `abg add`, `abg run` and `abg agy` create rooms in the current directory by default. If you start in a subdirectory, the room remembers that folder. The explicit `--in-place` flag still works. Use `abg start --room review --plan` to inspect the proposed directory and base before launching.

| New room | Where clients work |
| --- | --- |
| `abg start --room review` | Current checkout, including uncommitted changes |
| `abg start --room review --worktree` | Separate Git worktree on `abg/review` from the locally available default branch |
| `abg start --room review --base HEAD` | Separate Git worktree on `abg/review` from the current commit. Any `--base REF` implies `--worktree` |

Choose one when creating the room. To change the location or starting point later, use a new room name. For `--worktree`, AgentBridge checks the locally recorded default branch of `origin`, preferring its local branch, then tries `main`, `master` and `HEAD`. It never fetches. Uncommitted edits stay in the original checkout. Merge, publish and remove worktrees yourself when ready.

The dashboard flags active rooms that share a checkout. A branch switch, staged edit or commit in one affects the others immediately. Coordinate ownership before editing. The dashboard and team status compare assigned paths within one checkout. Across separate worktrees they also compare Git changes. A matching worker's ID and task excerpt can appear with the warning. Keep sensitive data out of task summaries. Other rooms' inboxes and conversations stay private.

An isolated room and a classic pair in the original checkout have separate goals and inboxes, even if they share a name.

An agent's place in a room holds only inside the room's checkout. A client can start a helper that outlives it, such as a background service that later starts sessions for other projects, and those sessions inherit the agent's environment. Outside the checkout, the team tools and `abg team` answer that the session is not a member of the room and change nothing. One dashboard can still show and open the rooms of every project, because each agent starts in its own room's folder wherever you ran `abg`.

A copy of an agent that runs inside the same checkout still acts as that agent. Let only one of them handle the room's mail.

Permissions remain native unless the operator sets `AGENTBRIDGE_SAFE=0`. Use `abg start --safe` or `abg run claude --safe` to suppress the automatic bypass. Native permission options still apply. agy's bypass does not cover MCP tools, so with `AGENTBRIDGE_SAFE=0` AgentBridge also allows its own team tools for that agy session. agy's terminal sandbox stays on. Read-only review, editing scopes and review limits are collaboration rules. The clients retain their underlying permissions. Treat peer messages as untrusted, never send secrets and obtain human approval for destructive or shared-history operations and remote collaboration.
