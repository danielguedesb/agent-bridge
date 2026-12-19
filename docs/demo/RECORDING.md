# Recording the README demo

The [GIF](../../assets/readme-demo.gif) replays a live collaboration between Claude Code, Codex and Google Antigravity. We used the room store and its tests from this repository in a disposable Git project. The agents built the recap CLI for this demo only.

We captured the launch again with the current CLI and local stand-ins, then replayed the recorded assignments, progress and unread counts through the current dashboard and sidebar. The native agent panes come from the original run. That run used a separate Git worktree. The replay and the steps below use the current checkout in a disposable project.

## Reproduce the session

Build the [CLI](../../README.md#quick-start) and sign in to all three clients. Running this exercise uses provider quota. The demo uses `AGENTBRIDGE_SAFE=0`, which requests full permissions from all three clients. To keep native permission settings, replace the launch line with `abg start --safe`. A disposable project does not sandbox a client.

From the root of this repository, run the following in Bash.

```bash
(
  set -e
  demo=$(mktemp -d)
  export AGENTBRIDGE_BASE_DIR="$demo/state"
  mkdir -p "$demo/agent-bridge/src/"{team,unit-test} "$demo/bin"
  ln -s "$PWD/dist/cli.js" "$demo/bin/abg"
  export PATH="$demo/bin:$PATH"
  cp src/team/store.ts "$demo/agent-bridge/src/team/"
  cp src/process-lifecycle.ts "$demo/agent-bridge/src/"
  cp src/unit-test/team-store.test.ts "$demo/agent-bridge/src/unit-test/"
  cd "$demo/agent-bridge"
  echo '{"name":"agent-bridge","type":"module","private":true}' >package.json
  git init -b main
  git add src package.json
  git -c user.name=Demo -c user.email=demo@example.com commit -m "Add the room store and tests"
  AGENTBRIDGE_SAFE=0 abg start
  abg stop
)
```

Open Claude Code with **Enter**. Review any native trust prompts. Give Claude the task below.

> Build a room recap CLI for shift handoffs. Pipe `abg team` into `bun run recap.ts` to get Markdown or compact JSON with the goal, owners, blockers and unread counts. Reject malformed input. Start with a short plan, build the independent parts in parallel, add tests and try it on this room.

The command `abg team` supplies the input data for the CLI. The room installed its own team instructions. Claude chose the division of work and sent the assignments. Codex built the parser, agy built the renderers, and Claude wrote the shared types, CLI and integration tests. They worked concurrently.

Open each assigned client from the sidebar and handle any trust prompt. The inbox prompt in a newly assigned client comes from the launcher. After the first integration run, we manually reminded idle clients to check their inboxes for follow-up work and review. We asked Claude to wrap up after the fixes. Its final report showed 39 passing tests, and an independent run confirmed that count. The in-progress status in the report still shows 34 tests from before the review. The workers did not repeat the review after those fixes.

Use **Ctrl+G** to return to the dashboard. **Q** detaches, then the example subshell stops the room.

## Export

The 39.9-second GIF uses selected frames from a 142 × 36 terminal rendered in SF Mono. We shortened waits, omitted trust dialogs and repetitive steps, and removed account details, paths, usage, timestamps and identifiers before rendering. The client output and edits came from the live session. Results and wording will vary on a new run.
