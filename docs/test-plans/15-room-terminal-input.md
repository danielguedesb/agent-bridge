# Room terminal input test plan

This plan checks that the mouse wheel, a trackpad swipe, a text selection and native key chords reach the right place when an agent is shown beside the sidebar of a [local room](../LOCAL-ROOMS.md#scroll-and-select). The automated tests cover the input rules. The manual steps need real host terminals, because the wheel behavior differs between them.

## Automated

```bash
bun test src/unit-test/team-room-input.test.ts src/unit-test/team-pane.test.ts src/unit-test/team-selection.test.ts src/unit-test/team-terminal-output.test.ts
bun test src/integration-test/team-terminal.test.ts -t "pane viewer gets the history"
```

| Behavior | Test |
| --- | --- |
| Arrow keys of either direction after a wheel report are dropped | `arrow keys that follow a wheel report never reach the client, in the same read or the next` |
| Pressed arrow keys are kept | `arrow keys that the operator presses stay with the client` |
| Each wheel report is three lines in any terminal | `each report is three lines in both directions, however fast they come` |
| A key or report that a read cuts in two is put together again | `a wheel report and its arrow keys mean the same at every split` and the two tests after it |
| The Escape key is not delayed | `an Escape key passes at once, and a sequence that never ends is passed on after a moment` |
| A pane receives the history it asks for, full screen none | `a pane viewer gets the history that a full-screen viewer leaves out, as deep as it asks` |
| The top of the recent history loads the rest | `the top of the recent history reloads the view with all of it, and the screen is never cleared for it` |
| The reloaded view shows the same lines, also after new output | `a pane that reloads its history keeps its picture until all has arrived, then shows the same lines` |
| A cleared history or an alternate buffer asks for nothing older | `a client that clears its history or shows another buffer has nothing older to ask for` |
| A viewer that was ended gets no later output | `a viewer that is ended before it took the snapshot gets no later output and raises no error` |
| A history over 4 MiB reaches the viewer | `a history larger than the limit reaches the viewer with later output behind it, and only that output counts` |
| A drag selects and the release copies | `a drag over a client that does not track the mouse selects, and the release copies` |
| The selection follows its text | `a drag selects text that stays selected while the view scrolls, and typing or a resize drops it` |
| The selection follows its text in a full history | `a selection stays on its text while a full history drops its oldest lines` |
| A cleared history or another buffer drops the selection | `a selection goes with the history that the client clears and with the buffer it leaves` |
| A modifier key during a drag still ends the selection | `a modifier key that goes down during a drag does not strand the selection` |
| A lost release leaves the sidebar usable | `a release that the terminal never sent leaves the sidebar usable` |
| Double and triple press | `a second press on the same cell takes the word and a third the line, within 400 ms` |
| A tracking client keeps the mouse | `a client that tracks the mouse keeps its own selection and sees motion only if it asked` |
| Copied text is UTF-8 | `macOS uses pbcopy directly` |
| Typing returns to the prompt | `typing returns to the prompt, and the wheel, the mouse, focus changes and room keys do not` |
| The key after Ctrl+X goes to Claude Code or Codex | `Ctrl+X gives the next switch key to Claude Code and Codex, across reads or in one read` |
| Ctrl+X is an ordinary key elsewhere | `Ctrl+X is no prefix in agy or a custom client, where the next switch key still switches` |
| The chord expires after three seconds | `the Ctrl+X prefix expires after three seconds even with focus events` |
| Mouse and focus reports do not use up the chord | `mouse and focus reports between keystrokes leave the chord pending` |
| Other keys, a paste and a new view cancel the chord | `Escape, arrows, ordinary keys, a second Ctrl+X and pasted data cancel a chord` |
| Room keys keep working after Ctrl+X | `Ctrl+G, Ctrl+Q and F7 still control the room after Ctrl+X` |

## Manual

Start a room with at least two interactive agents, for example `abg start claude codex agy`. Agents that were started by an older build keep its 1,000-line history, so restart the room first. Run steps 1 to 8 with a trackpad in Terminal.app or iTerm2 and in the terminal that you use every day. A JetBrains terminal before 2025.3 reports a swipe incorrectly on macOS, so step 1 can scroll unevenly or the wrong way there. The draft and the prompt history must stay unchanged in every terminal.

| # | Step | Expected |
| --- | --- | --- |
| 1 | Let Claude Code print more than a screen, type a draft without sending it, then swipe up and down over its terminal, slowly and with a flick, also slightly sideways | The output scrolls in the direction of the swipe. The draft and the prompt history are unchanged and Claude Code shows no "scroll wheel is sending arrow keys" notice. |
| 2 | Repeat step 1 in agy and in Codex | agy scrolls like Claude Code. Codex scrolls its own transcript and its prompt history stays put. |
| 3 | Switch to another agent with **Ctrl+S** and back with **Ctrl+A**, swipe up, then type a letter | The earlier output is still there to scroll through. Typing shows the prompt again. |
| 4 | Press the Up and Down arrow keys in Claude Code's prompt, also right after a swipe has ended | The prompt history moves as it does outside a room. |
| 5 | Turn the wheel over the sidebar | Only the roster scrolls. |
| 6 | In an agent that has printed more than 1,000 lines, keep swiping up | Scrolling continues past the first 1,000 lines without a visible jump, up to the first line that the client still shows. |
| 7 | In Claude Code and in agy, press and slide over a few words, then paste in another application. Include an accented letter. Repeat with a double and a triple press | The text is highlighted while you slide. The paste gives exactly the selected text, the word and the line. |
| 8 | Select text, swipe up and down, then type a letter | The highlight stays on its text while it scrolls and disappears when you type. |
| 8a | Start a selection, press and hold **Ctrl** while you slide, then let go of the button | The text is copied and the next click on the sidebar switches agents. |
| 9 | While Claude Code works, type a message, then press **Ctrl+X** and **Ctrl+S** | Claude Code sends the queued message. The room stays on Claude Code. |
| 10 | Press **Ctrl+S** alone | The room switches to the next agent. |
| 11 | Press **Ctrl+X**, wait four seconds, then press **Ctrl+S** | The room switches to the next agent. |
| 12 | Press **F7**, then **Ctrl+S** | The key goes to the client. Press **F7** again to restore the sidebar. |
| 13 | In agy, press **Ctrl+X** and then **Ctrl+S** | The room switches to the next agent. agy does not submit its draft. |
