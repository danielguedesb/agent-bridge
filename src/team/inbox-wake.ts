import type { Terminal } from "@xterm/headless";
import type { Socket } from "node:net";

// These fixed prompts must fit on one input line. Never interpolate room data,
// even a member name. The model retrieves the task through its own inbox.
const prompts = {
  codex: "Check team_status and team_inbox.",
  agy: "Run abg team and abg team inbox.",
};

type Composer = keyof typeof prompts;

// Look only at the native input area, never a transcript match. Require the
// same composer before paste and again with the exact echo before Enter.
export function atPrompt(screen: Terminal, client: Composer, expected = "") {
  if (!screen.modes.bracketedPasteMode) return false;
  const b = screen.buffer.active;
  const line = (y: number) => b.getLine(b.baseY + y)?.translateToString(true) ?? "";
  const rule = (y: number) => /^─{12,}$/.test(line(y).trim());
  const y = b.cursorY;
  if (y < 1 || y + 1 >= screen.rows || !rule(y - 1) || !rule(y + 1)) return false;
  const row = line(y);
  const mark = client === "codex" ? "›" : ">";
  if (row !== mark && !row.startsWith(mark + " ")) return false;
  if (b.cursorX !== 2 + expected.length) return false;
  const content = row.slice(2);
  if (expected) {
    if (content !== expected) return false;
  } else if (client === "agy") {
    // agy shows an initial mode hint until the first keystroke. The
    // shortcuts footer disappears for drafts, including after our paste.
    if (!line(y + 2).trimStart().startsWith("? for shortcuts")) return false;
    if (content && !/^\w+ mode: .+ \(shift\+tab to cycle\)$/i.test(content)) return false;
  } else {
    // Codex renders a dim example even on an empty line. Moving the cursor
    // to the beginning of a real draft must never make that draft eligible.
    if (!content.trim()) return false;
    const prompt = b.getLine(b.baseY + y)!;
    for (let x = 2; x < row.length; x++) {
      if (row[x] !== " " && !prompt.getCell(x)?.isDim()) return false;
    }
  }
  for (let i = Math.max(0, y - 5); i < screen.rows; i++) {
    if (client === "codex" && /^\s*↳ /.test(line(i))) return false;
    if (/esc (?:to )?(interrupt|cancel|stop|close|back)\b|enter to confirm|waiting for approval/i.test(line(i))) return false;
  }
  return true;
}

// The terminal owner survives dashboard detach and owns the delivery cursor.
// A reminder does not acknowledge messages. Only team_inbox removes them.
export function watchInbox(client: string, screen: Terminal, latest: () => number,
                           write: (bytes: string) => void, delivered = 0) {
  let listener: Socket | undefined;
  let stopped = false;
  let ready = false;
  let inputAt = performance.now();
  let echoDeadline = 0;
  let agyBusy = false;
  if (client === "agy") screen.onTitleChange(title => {
    if (title.startsWith("Antigravity · ")) agyBusy = title !== "Antigravity · idle";
  });

  // Give an already waiting team_inbox call time to drain the queue first.
  // Check again after each screen flush to avoid waking on a consumed message.
  function pending() {
    try { return latest(); } catch { return 0; }
  }

  function tick() {
    if (stopped) return;
    const message = pending();
    if (message <= delivered || agyBusy) {
      ready = false;
      echoDeadline = 0;
      return;
    }
    if (client === "claude") {
      if (!listener?.writable || listener.destroyed) { ready = false; return; }
      if (!ready) { ready = true; return; }
      listener.end("1");
      listener = undefined;
      delivered = message;
      ready = false;
      return;
    }
    if (client !== "codex" && client !== "agy") return;
    const full = prompts[client] + " Continue the team task.";
    const prompt = screen.cols >= full.length + 5 ? full : prompts[client];
    if (performance.now() - inputAt < 1200 || screen.cols < prompt.length + 5) return;
    if (echoDeadline) {
      if (performance.now() > echoDeadline) { echoDeadline = 0; return; }
      if (!atPrompt(screen, client, prompt)) {
        // Allow slow repaints while the original empty prompt is still
        // visible. A menu, changed draft or busy client cancels submission.
        if (!atPrompt(screen, client)) echoDeadline = 0;
        return;
      }
      echoDeadline = 0;
      delivered = message;
      write("\r");
      return;
    }
    if (!atPrompt(screen, client)) { ready = false; return; }
    if (!ready) { ready = true; return; }
    ready = false;
    echoDeadline = performance.now() + 2000;
    write("\x1b[200~" + prompt + "\x1b[201~");
  }

  function poll() {
    if (stopped) return;
    // Flush outstanding writes before inspecting xterm. Poll only the
    // database while idle, and allow multiple frames for a slow echo.
    if (client !== "claude" && (ready || echoDeadline || pending() > delivered)) {
      screen.write("", () => {
        tick();
        if (!stopped) timer = setTimeout(poll, echoDeadline ? 100 : 500);
      });
      return;
    }
    if (client === "claude" && listener) tick();
    timer = setTimeout(poll, 500);
  }
  let timer = setTimeout(poll, 500);
  return {
    listen(socket: Socket) {
      if (stopped || client !== "claude") return socket.end();
      listener?.end();
      listener = socket;
      socket.once("close", () => { if (listener === socket) listener = undefined; });
      socket.resume();
    },
    input() {
      if (client === "claude") return;
      inputAt = performance.now();
      ready = false;
      echoDeadline = 0;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      listener?.end();
      listener = undefined;
    },
  };
}
