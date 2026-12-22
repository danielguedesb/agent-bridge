# Room skills test plan

This plan checks that every agent in a [local room](../LOCAL-ROOMS.md#room-skills) finds the built-in skills, reads them without extra setup and follows them. It also covers the project headings and the working directory on the dashboard.

## Automated

```bash
bun test src/unit-test/team-skills.test.ts src/unit-test/role-patterns.test.ts
bun test src/integration-test/team-mcp.test.ts -t "room skills"
bun test src/integration-test/team-cli.test.ts -t "team skill"
bun test src/unit-test/team-dashboard.test.ts -t "a project is a heading|the working directory"
```

| Behavior | Test |
| --- | --- |
| The texts suit every client and name only tools that exist | `the texts name no client and only tools that exist` |
| A teammate with unfinished work is left out, and a seat edits and assigns nothing | `whoever seats teammates takes no work away, and a seat neither edits nor delegates` |
| A review doesn't change what you only asked to have reviewed | `a request for a review alone changes nothing` |
| A briefing doesn't drop messages that it read | `a briefing starts no work and loses no message` |
| Agents hear about the skills before they need one | `agents hear about each skill before they need one, and get it as Markdown` |
| Reading changes nothing in the room | `room skills list and read by name without changing the team` |
| The command works without a room and reads no files | `team skill needs no room or session and reads by exact name only` |
| Projects look different from rooms | `a project is a heading, and its rooms are indented below it` |
| The list has space around its text, and a selection moves nothing | `the text in the list of rooms has space around it, and a selection moves nothing` |
| A room shows where its agents work | `the working directory of a room stays readable at every size` |
| Two projects with the same name stay distinct once selected and before you close one | `two projects with one name stay distinct in the header and the question` |
| The new line never hides the question of a waiting agent | `only what waits for the operator is solid amber, and its question takes the space of the details` |

## Manual

Use a scratch project with a small change that has a known defect, and a separate state folder (`AGENTBRIDGE_BASE_DIR`). Run every step with the build under test. Don't name a skill or a tool in your requests.

1. Start a room with Claude Code and Codex. Ask one of them: "Have the team review my uncommitted change."
   - Expected: it reads `panel`, assigns the other one as reviewer, and checks the finding itself. It ends with a verdict that names the defect and who reviewed. Your files are unchanged.
2. Ask the other one: "Get proposals from the team for how to store the settings."
   - Expected: it reads `proposals`. If the first one still drives, it asks for a handoff or passes the request on. Nothing gets built, and it ends with one question.
3. Ask either one: "Catch me up on this room."
   - Expected: it reads `catch-up`, assigns nothing and leaves the files alone. The briefing starts with what needs you.
4. Repeat step 1 while the other agent works on an assignment.
   - Expected: the assignment stays in place, and the report says that this agent took no part.
5. Open the dashboard with rooms in two projects, one of them with its own worktree (`--worktree`).
   - Expected: each project is a heading with its rooms below it. **Directory** shows the worktree's own path for that room.
