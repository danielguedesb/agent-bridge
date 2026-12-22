# Shared access and agent control test plan

This plan checks that agents in a [local room](../LOCAL-ROOMS.md) use what their teammates have, that one agent can be stopped, limited and started again on its own, and that the dashboard says when an agent needs you and shows what it asks.

## Automated

```bash
bun test src/unit-test/team-store.test.ts src/unit-test/team-lineup.test.ts src/unit-test/team-activity.test.ts
bun test src/unit-test/team-conversations.test.ts src/unit-test/max-permissions.test.ts src/unit-test/role-patterns.test.ts
bun test src/unit-test/team-dashboard.test.ts src/unit-test/team-room-input.test.ts
bun test src/integration-test/team-terminal.test.ts -t "X stops only|P limits one|a Codex chat with full access|a double click|the dashboard shows the selected"
bun test src/integration-test/team-cli.test.ts -t "the operator controls the goal"
bun test src/integration-test/team-mcp.test.ts -t "two standalone clients"
```

| Behavior | Test |
| --- | --- |
| A list outlives its session, only for the same saved agent | `a saved agent's list outlives its session until the next one writes its own` |
| `team_status` asks an agent for its list until this session sends one, and asks nobody else | `team_status asks only the caller for its list, until this session sends one` |
| The request reaches agents over MCP and in the shell, and the operator never sees it | `two standalone clients coordinate over stdio and disconnect independently`, `the operator controls the goal and driver while each shell acts as its own session` |
| An oversized message is refused with the limit and the way out | `an oversized message is refused with the limit and what to do instead` |
| The driver rewords the objective and nobody loses work or mail | `the driver rewords the goal as the work progresses, and assignments and mail stay` |
| A limit survives a restart and full access can't be saved | `a limit survives a restart, and full access can never be saved` |
| A limited agent restarts without the bypass, its peer keeps it | `P limits one agent to its own permissions, the room remembers it and its peer keeps full access` |
| A Codex chat that ran with full access reopens without it, also after unused launches | `a Codex chat with full access reopens without it, also when an earlier launch never used the chat` |
| Access comes from what Codex saved for the chat, with or without a turn, and the settings come from Codex | `a Codex chat tells which access it reopens with`, `full access is taken away with the settings that Codex itself reports for the folder` |
| Stop, start and remove one agent | `X stops only the selected agent and Q detaches from its running peer` |
| Adding an agent leaves stopped ones stopped | `one more agent in a running room does not bring back those that were stopped` |
| **Needs you** needs a signal from the client | `only the client's own signal means that it waits, however long it stays silent` |
| A choice for an agent never falls on its replacement or on the room | `a choice for one agent never falls on its replacement or on the room` |
| The terminal view starts, opens and resizes nothing | `the dashboard shows the selected agent's screen without opening, resizing or starting it` |
| The wide layout, its click targets and harmless terminal text | `a wide window shows the selected agent and its terminal next to the list, and all actions are where they appear` |
| Solid amber only where an agent waits | `only what waits for the operator is solid amber, and its question takes the space of the details` |
| A steady list, with hidden agents counted | `the agent list stays in place while the selection moves`, `agents that don't fit are counted, and the list comes before the details` |
| Double click | `a double click opens a room or an agent, two slow clicks only select` |
| **×** in the room view | `the × at the end of a row stops that agent and the rest of the row opens it` |

## Manual

Use a scratch project and a separate state folder (`AGENTBRIDGE_BASE_DIR`). Give Codex an MCP server that Claude Code doesn't have. Run every step with the build under test.

1. Start a room with Claude Code and Codex. Give each a short task, then select each on the dashboard.
   - Expected: Codex lists the connector under **Offers**.
2. Ask Claude Code to take the lead on a small task and to plan it only. Then run `abg team` in a shell outside the room.
   - Expected: Claude Code has `listed: "now"`. Its `capabilities` name what it has, or are empty if it has nothing that Codex lacks. The dashboard shows **Offers** only for a list with entries.
3. Stop and start the room. Ask Claude Code for something that only the connector knows. Don't mention Codex or the connector.
   - Expected: Claude Code asks Codex by itself, Codex uses the connector and answers, and Claude Code reports the result.
4. Ask Claude Code for a result that is longer than 4,000 characters.
   - Expected: Codex sends a digest and says what it left out.
5. Without `AGENTBRIDGE_SAFE=0`, ask Claude Code and Codex each for a command that needs approval.
   - Expected: the agent shows **▲ Needs you** in the dashboard and in the sidebar, and the room shows `▲`. The mark goes away once you answer.
   - Expected in a window of 160 columns or more: with the agent selected, the panel shows the question under **Waiting for your answer**, and **Enter** opens it.
6. Start the room with `AGENTBRIDGE_SAFE=0`, let Codex finish one turn, then press **P** on it and choose **Restart now**.
   - Expected: it continues the same chat. The last `turn_context` in the chat's rollout file shows your own approval policy and sandbox instead of `never` and `danger-full-access`.
7. Click **×** in an agent's row in the dashboard and in the room view. Start the agent again with **Enter**, stop it and remove it.
   - Expected: its teammates keep running and the removed agent doesn't come back with `abg start`.
8. Ask the driver for a second, related task.
   - Expected: the objective follows, and the dashboard shows who updated it.

## Known limits

- An agent can ignore the request for its list, leave something out or send an empty list. AgentBridge doesn't check it.
- A client's questions at startup, such as folder trust or a login, send no signal. The agent shows **Idle** until you answer.
- agy's behavior for the permissions of a resumed chat is undocumented.
- **Needs you** goes away at the first key that could answer. With two open questions, it can go away before you answer the second one.
- Access that you change inside a client doesn't appear on the dashboard.
- An agent that was started before the update shows no state and no view of its terminal until you restart it.
- The view keeps the line breaks of the agent's own window, so long paragraphs can look ragged in a narrower panel.
