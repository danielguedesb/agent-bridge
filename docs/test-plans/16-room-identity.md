# Room identity test plan

This plan checks that an agent's place in a [local room](../LOCAL-ROOMS.md#working-copies-and-permissions) holds only inside the room's checkout. A process that inherited the agent's environment in another project gets an explanation and changes nothing.

## Automated

```bash
bun test src/unit-test/team-identity.test.ts
bun test src/integration-test/team-cli.test.ts -t "inherited outside its room"
bun test src/integration-test/team-mcp.test.ts -t "inherited outside its room"
```

| Behavior | Test |
| --- | --- |
| The identity holds in the checkout, below it and through a link | `holds in the room's checkout and below it, through a link too` |
| Another project, a sibling with the same prefix and the parent folder are refused | `is refused in another project, a sibling with the same prefix and the parent folder` |
| A room started in a subfolder covers its whole checkout | `a room started in a subfolder covers its whole checkout` |
| A room in its own worktree does not cover the source checkout | `a room in its own worktree does not cover the checkout it came from` |
| A server that the unit's terminal staged outside the checkout keeps working, for that unit only | `holds in the folder where the unit's own terminal staged a server, for that unit only` |
| Manual and classic state directories behave as before | `a state directory that records no checkout is left as it was` |
| Every `abg team` action from another project fails with the reason and changes nothing | `an identity that a process inherited outside its room is refused and changes nothing` |
| A session hook from another project does not replace the agent's saved conversation | the same test |
| The team server from another project answers every tool with the reason and sends no team instructions | `a server whose identity was inherited outside its room answers every tool with the reason` |

## Manual

Use two projects, each with its own room. Run every step with the build under test.

1. Start a room in project A with Claude Code. In its pane, start a background session, so that Claude Code's background service starts from this room.
2. Start a room in project B with Claude Code. From its pane, start a background session.
3. In the background session of project B, ask for the team status.
   - Expected: the answer says that the session inherited the identity of the room in project A, that it is not a member and that team tools are off. It names both folders.
4. In project A's room, send the Claude agent a message from another agent, then ask the background session of project B to read its inbox.
   - Expected: the same refusal. The message is still unread in project A's room.
5. In project A's own pane, ask for the team status and read the inbox.
   - Expected: both work as before, also from a subfolder of the checkout.
6. Start a room with agy and ask it for the team status.
   - Expected: it works. agy starts the team server in the folder that the room staged for it, outside the checkout.
7. Open both rooms from one dashboard that was started in project A.
   - Expected: project B's agents work in project B's folder and keep their team tools.

## Known limits

- A copy of an agent that runs inside the room's checkout still acts as that agent.
- A session that already runs keeps the build it started with. Close background sessions that were started before the update.
- In a session that inherited a room identity, the classic pair plugin stays off, as before.
