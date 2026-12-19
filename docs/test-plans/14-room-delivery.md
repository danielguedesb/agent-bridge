# Room delivery test plan

This plan checks that running teammates in a [local room](../LOCAL-ROOMS.md#when-clients-start) read their inbox without a human reminder, and that the dashboard shows when delivery is stuck. The automated tests use stand-in clients. The manual checks need real Claude Code, Codex and agy sessions, because prompt detection and hooks depend on each client's version.

## Automated

```bash
bun test src/unit-test/team-inbox-wake.test.ts src/unit-test/team-store.test.ts src/unit-test/team-dashboard.test.ts src/unit-test/team-clients.test.ts
bun test src/integration-test/team-terminal.test.ts -t "opened teammates"
```

| Behavior | Test |
| --- | --- |
| One reminder, two spaced retries, then a stall | `unread mail gets one reminder and two spaced retries` |
| Reminder limit per unit | `a rolling budget pauses a runaway conversation` |
| Operator input cancels a submit, and the stranded reminder is submitted later | `operator input cancels a pending submit` |
| A changed draft is never submitted | `an operator draft that extends the reminder` |
| More than one inbox batch | `mail left behind by a full inbox batch` |
| Claude is not retried inside a running turn | `Claude is reminded again when a turn ends with unread mail` |
| All agy modes and a divider with an indicator | `every agy mode, a truncated hint and an indicator on the divider` |
| Review, reply and follow-up across three clients | `opened teammates pick up reviews and follow-ups` |
| A watched session knows that it is reminded | `team_status tells a session whether its room terminal reminds it` |
| A first goal keeps queued mail | `a first goal keeps the mail that was queued before it` |
| agy's team tools and permissions | `agy gets the team MCP server from a private plugin` and `the agy permission bypass also covers the team tools` in `team-clients.test.ts` |

## Manual

Start a room with `abg start claude codex agy` and open every client once. Note each client's version in the results.

| # | Steps | Expected |
| --- | --- | --- |
| 1 | Ask Claude Code to assign a read-only review to Codex and agy, then wait | Both start within a few seconds. Their reports wake the idle driver. Nobody types a reminder. |
| 2 | While the driver is working, have a teammate send it a message | The driver sees the reminder at its next tool call and reads its inbox. |
| 3 | Press Esc during a driver turn, send it one more prompt, then have a teammate report | The driver is woken by the report. |
| 4 | Detach the dashboard, wait for a teammate's report, attach again | The driver was woken while detached. |
| 5 | Resize the dashboard while a Codex or agy reminder is being pasted | The reminder may stay in the prompt. It is submitted about five seconds later. |
| 6 | Type a draft into Codex or agy, then send that unit a message | Nothing is pasted or submitted. After two minutes the dashboard shows `waiting`. Delivery continues after you clear the draft. |
| 7 | Send one unit 21 messages with `abg team send` | One reminder. The unit reads until its inbox is empty. If it stops after the first 20, a second reminder follows. |
| 8 | Tell a Codex or agy unit to ignore inbox reminders for this test, then send it a message | Three reminders over about three minutes. The dashboard then shows `! stalled`. A new message starts a new round. |
| 9 | Change the goal with `abg team goal` while a unit has unread mail | The unread count and the delivery status are cleared. No unit is woken. |
| 10 | Switch agy to Accept-edits and to Best-of-N before its first prompt, then assign it work | agy starts in both modes. |
| 11 | Start the room with `AGENTBRIDGE_SAFE=0` and assign agy a task | `/mcp` in agy lists `agentbridge_team`. agy reads its inbox and reports with the team tools. It never asks to run `abg`. |
| 12 | Start the room without `AGENTBRIDGE_SAFE=0` and assign agy a task | agy asks for its native permission before it uses a team tool. |
| 13 | Give the driver a task that needs a review, then watch it after it assigns the work | The driver ends its turn and stays idle. The reviewer's report wakes it. It does not loop on `team_inbox`. |

## Results

Record the date, the branch and commit, the three client versions and a pass or fail for each row. Attach the dashboard's delivery status text for rows 6 and 8.
