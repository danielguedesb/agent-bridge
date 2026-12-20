# Room terminal input test plan

This plan checks that the mouse wheel and native key chords reach the right place when an agent is shown beside the sidebar of a [local room](../LOCAL-ROOMS.md#inside-a-room). The automated tests cover the input rules. The manual steps need real host terminals, because the wheel behavior differs between them.

## Automated

```bash
bun test src/unit-test/team-room-input.test.ts src/unit-test/team-pane.test.ts
bun test src/integration-test/team-terminal.test.ts -t "pane viewer gets the history"
```

| Behavior | Test |
| --- | --- |
| Arrow keys that repeat a wheel report are dropped | `arrow keys that repeat a wheel report never reach the client, in the same read or the next` |
| Pressed arrow keys are kept | `arrow keys that the operator presses stay with the client` |
| A pane receives the history on attach, full screen does not | `a pane viewer gets the history that a full-screen viewer leaves out` |
| Typing returns to the prompt | `typing returns to the prompt, and the wheel, the mouse, focus changes and room keys do not` |
| The key after Ctrl+X goes to Claude Code or Codex | `Ctrl+X gives the next switch key to Claude Code and Codex, across reads or in one read` |
| Ctrl+X is an ordinary key elsewhere | `Ctrl+X is no prefix in agy or a custom client, where the next switch key still switches` |
| The chord expires after three seconds | `the Ctrl+X prefix expires after three seconds even with focus events` |
| Mouse and focus reports do not use up the chord | `mouse and focus reports between keystrokes leave the chord pending` |
| Other keys, a paste and a new view cancel the chord | `Escape, arrows, ordinary keys, a second Ctrl+X and pasted data cancel a chord` |
| Room keys keep working after Ctrl+X | `Ctrl+G, Ctrl+Q and F7 still control the room after Ctrl+X` |

## Manual

Start a room with at least two interactive agents, for example `abg start claude codex`. Run steps 1 to 4 in the terminal of IntelliJ IDEA 2024.2 (classic terminal) and in one other terminal, such as a JetBrains 2025.2 IDE, iTerm2 or Ghostty.

| # | Step | Expected |
| --- | --- | --- |
| 1 | Let Claude Code print more than a screen, type a draft without sending it, then turn the wheel up and down over its terminal | The output scrolls. The draft is unchanged and Claude Code shows no "scroll wheel is sending arrow keys" notice. |
| 2 | Switch to another agent with **Ctrl+S** and back with **Ctrl+A**, turn the wheel up, then type a letter | The earlier output is still there to scroll through. Typing shows the prompt again. |
| 3 | Press the Up and Down arrow keys in Claude Code's prompt | The prompt history moves as it does outside a room. |
| 4 | Turn the wheel over the sidebar | Only the roster scrolls. |
| 5 | While Claude Code works, type a message, then press **Ctrl+X** and **Ctrl+S** | Claude Code sends the queued message. The room stays on Claude Code. |
| 6 | Press **Ctrl+S** alone | The room switches to the next agent. |
| 7 | Press **Ctrl+X**, wait four seconds, then press **Ctrl+S** | The room switches to the next agent. |
| 8 | Press **F7**, then **Ctrl+S** | The key goes to the client. Press **F7** again to restore the sidebar. |
| 9 | In agy, press **Ctrl+X** and then **Ctrl+S** | The room switches to the next agent. agy does not submit its draft. |
