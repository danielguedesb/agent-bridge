import type { Terminal } from "@xterm/headless";
import type { State } from "./store";

const TICK = 1000;
/** Output in this many of the last seconds means a running turn. A redraw or
 * a late status line fills one or two. */
const BUSY = 3;
const WINDOW = 5;
/** Output this soon after a keystroke is its echo. */
const ECHO = 400;

// What a client's terminal sends by itself: mouse, focus and query reports.
const reports = /\x1b\[(?:<[\d;]*[mM]|[IO]|\?[\d;]*u|[?>]?[\d;]*(?:[cnRt]|\$y))|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// A dialog closes on Enter, Escape, Ctrl+C or a letter or digit, never on an arrow.
// With the kitty keyboard protocol, any of those can arrive as CSI … u.
const answers = /[\r\n\x03]|\x1b(?![[O])|[^\x00-\x1f\x7f]/;

/** Whether what an operator sent to the client can answer a dialog. */
export function answersDialog(bytes: Buffer) {
  const keys = bytes.toString("latin1").replace(reports, "").replace(/\x1b[[O][\d;:]*(?!u)[A-Za-z~]/g, "");
  return answers.test(keys);
}

/**
 * Publishes what a client is doing. Silence never counts as waiting: a long
 * tool can be silent too. Only the client's own signal means that it asks.
 */
export function watchActivity(report: (state: State) => boolean, now = () => performance.now()) {
  const seconds = new Set<number>();
  let inputAt = -Infinity;
  let asking = false;
  let published: State = "";

  function tick() {
    const second = Math.floor(now() / 1000);
    for (const seen of seconds) if (seen <= second - WINDOW) seconds.delete(seen);
    const busy = seconds.size >= (published === "working" ? 1 : BUSY);
    const next = asking ? "asking" : busy ? "working" : "idle";
    if (next !== published && report(next)) published = next;
  }
  const timer = setInterval(tick, TICK);
  tick();
  return {
    tick,
    output() {
      if (now() - inputAt > ECHO) seconds.add(Math.floor(now() / 1000));
    },
    input(bytes: Buffer) {
      inputAt = now();
      if (asking && answersDialog(bytes)) { asking = false; tick(); }
    },
    /** The client opened a dialog, or closed it without the operator. */
    ask(open: boolean) {
      if (asking === open) return;
      asking = open;
      tick();
    },
    /** The client said that its turn ended, so nothing is open anymore. */
    done() {
      asking = false;
      seconds.clear();
      tick();
    },
    stop() { clearInterval(timer); },
  };
}

// Each client says in its own way that it waits for approval. A bell is what
// remains for a client that this bridge does not know.
export function watchDialogs(client: string, screen: Terminal, ask: (open: boolean) => void) {
  // Claude Code reports through a hook.
  if (client === "claude") return;
  if (client === "agy") {
    screen.onTitleChange(title => {
      if (title.startsWith("Antigravity · ")) ask(title === "Antigravity · asking");
    });
    return;
  }
  // OSC 9 with a leading 4 is a progress bar.
  screen.parser.registerOscHandler(9, data => {
    if (!data.startsWith("4;")) ask(true);
    return false;
  });
  if (client === "codex") return;
  screen.parser.registerOscHandler(777, data => {
    if (data.startsWith("notify;")) ask(true);
    return false;
  });
  screen.onBell(() => ask(true));
}
