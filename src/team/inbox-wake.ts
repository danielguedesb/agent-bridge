import type { Terminal } from "@xterm/headless";
import type { Socket } from "node:net";

// These fixed prompts must fit on one input line. Never interpolate room data,
// even a member name. The model retrieves the task through its own inbox.
const prompts = {
  codex: "Check team_status and team_inbox.",
  agy: "Check team_status and team_inbox.",
};

type Composer = keyof typeof prompts;

export interface Unread {
  count: number;
  oldest: number;
  latest: number;
}

export const WAKE = {
  poll: 500, // Inbox and screen sampling.
  quiet: 1200, // Pause after operator input before a paste.
  echo: 2000, // Time for a paste to appear.
  resume: 5000, // Pause after operator input before submitting a stranded reminder.
  retry: [30_000, 120_000], // Pauses before the second and third reminder.
  budget: 8, // Reminders per unit in one window.
  window: 600_000,
  waiting: 120_000, // An undeliverable reminder becomes visible after this long.
};

export type WakeTiming = typeof WAKE;

// The native input row under the cursor, or undefined when it isn't on screen.
function inputRow(screen: Terminal, client: Composer) {
  if (!screen.modes.bracketedPasteMode) return;
  const b = screen.buffer.active;
  const line = (y: number) => b.getLine(b.baseY + y)?.translateToString(true) ?? "";
  // A status or usage indicator can share the end of a divider.
  const rule = (y: number) => /^─{12,}/.test(line(y).trimStart());
  const y = b.cursorY;
  if (y < 1 || y + 1 >= screen.rows || !rule(y - 1) || !rule(y + 1)) return;
  const row = line(y);
  const mark = client === "codex" ? "›" : ">";
  if (row !== mark && !row.startsWith(mark + " ")) return;
  return { b, line, y, row, content: row.slice(2) };
}

// Look only at the native input area, never a transcript match. Require the
// same composer before paste and again with the exact echo before Enter.
export function atPrompt(screen: Terminal, client: Composer, expected = "") {
  const input = inputRow(screen, client);
  if (!input) return false;
  const { b, line, y, row, content } = input;
  if (b.cursorX !== 2 + expected.length) return false;
  if (expected) {
    if (content !== expected) return false;
  } else if (client === "agy") {
    // agy shows an initial mode hint until the first keystroke. The
    // shortcuts footer disappears for drafts, including after our paste.
    // A narrow pane truncates the hint, and mode names can contain dashes.
    if (!line(y + 2).trimStart().startsWith("? for shortcuts")) return false;
    if (content && !/^[\w-]+ mode: /i.test(content)) return false;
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

// A reminder follows from unread mail, never from an earlier attempt. The
// same unread mail gets one reminder and a bounded number of retries. New
// mail or a partial drain starts over. A rolling budget bounds a runaway
// conversation between units.
export function wakePolicy(timing: WakeTiming, now: number, launched?: Unread) {
  let notified = launched?.latest ?? 0;
  let mark = launched?.oldest ?? 0;
  // A launch prompt was the first reminder for mail that was already waiting.
  let attempts = launched?.count ? 1 : 0;
  let retryAt = now + (timing.retry[0] ?? 0);
  const recent: number[] = attempts ? [now] : [];
  return {
    check(mail: Unread, at: number) {
      if (!mail.count || mail.latest > notified || mail.oldest !== mark) attempts = 0;
      if (!mail.count) return { due: false, retry: false, state: "" };
      while (recent.length && at - recent[0] >= timing.window) recent.shift();
      const retry = attempts > 0;
      if (attempts > timing.retry.length) {
        return { due: false, retry, state: `stalled: ${mail.count} unread after ${attempts} reminders` };
      }
      if (retry && at < retryAt) return { due: false, retry, state: "" };
      if (recent.length >= timing.budget) {
        return { due: false, retry, state: `paused: ${timing.budget} reminders in ${Math.round(timing.window / 60_000)} min` };
      }
      return { due: true, retry, state: "" };
    },
    sent(mail: Unread, at: number) {
      attempts++;
      notified = Math.max(notified, mail.latest);
      mark = mail.oldest;
      retryAt = at + (timing.retry[attempts - 1] ?? 0);
      recent.push(at);
    },
  };
}

interface WakeOptions {
  /** Unread mail that a launch prompt already covers. */
  launched?: Unread;
  /** Publishes the delivery state for the operator. False asks for a retry. */
  report?: (state: string) => boolean | void;
  timing?: WakeTiming;
}

// The terminal owner survives dashboard detach and decides when to remind.
// A reminder does not acknowledge messages. Only team_inbox removes them.
export function watchInbox(client: string, screen: Terminal, unread: () => Unread,
                           write: (bytes: string) => void, options: WakeOptions = {}) {
  const { report, timing = WAKE } = options;
  const now = () => performance.now();
  const policy = wakePolicy(timing, now(), options.launched);
  const composer = client === "codex" || client === "agy" ? client : undefined;
  let listener: Socket | undefined;
  let midTurn = false;
  let stopped = false;
  let ready = false;
  let inputAt = now();
  let echoDeadline = 0;
  // Our own reminder, from its paste until its Enter. Only this exact text is
  // ever submitted, never a draft that merely reads the same.
  let pending = "";
  let pastedAt = 0;
  let seen = false;
  let blockedAt = 0;
  let state = "";
  let agyBusy = false;
  // A title without a state says nothing. The screen decides in that case.
  if (client === "agy") screen.onTitleChange(title => {
    agyBusy = title.startsWith("Antigravity · ") && title !== "Antigravity · idle";
  });

  function tell(next: string) {
    if (next === state) return;
    try {
      if (report?.(next) !== false) state = next;
    } catch { /* Publish again on the next poll. */ }
  }

  function blocked(mail: Unread) {
    blockedAt ||= now();
    const waited = now() - blockedAt;
    // A new round replaces an earlier verdict at once.
    if (waited < timing.waiting) return tell("");
    const why = composer ? "busy, a draft or an unknown prompt" : "turn in progress or interrupted";
    tell(`waiting ${Math.floor(waited / 60_000)}m: ${mail.count} unread, ${why}`);
  }

  function tick(mail: Unread) {
    if (stopped) return;
    const verdict = policy.check(mail, now());
    if (composer && pending) {
      const text = inputRow(screen, composer)?.content;
      if (text === pending) seen = true;
      // Once its echo was visible, any other input has replaced our reminder.
      // Before that, an empty prompt long after the paste means it was lost.
      else if (text !== undefined
          && (seen || (now() - pastedAt > 3 * timing.echo && atPrompt(screen, composer)))) {
        pending = "";
        echoDeadline = 0;
      }
    }
    if (!mail.count) {
      ready = false;
      echoDeadline = 0;
      blockedAt = 0;
      return tell("");
    }
    if (composer && echoDeadline) {
      if (agyBusy || now() > echoDeadline) {
        echoDeadline = 0;
        return;
      }
      if (!atPrompt(screen, composer, pending)) {
        // Allow slow repaints while the original empty prompt is still
        // visible. A menu, changed draft or busy client cancels submission.
        if (!atPrompt(screen, composer)) echoDeadline = 0;
        return;
      }
      echoDeadline = 0;
      pending = "";
      return write("\r");
    }
    if (composer && pending && !agyBusy && atPrompt(screen, composer, pending)) {
      // A cancelled or late submit left our reminder in the composer. Finish
      // that attempt once the operator has been away. Never clear a prompt.
      if (now() - inputAt < timing.resume) {
        ready = false;
        return blocked(mail);
      }
      if (!ready) {
        ready = true;
        return;
      }
      ready = false;
      blockedAt = 0;
      pending = "";
      // For new mail or a due retry, this is the next reminder.
      if (verdict.due) policy.sent(mail, now());
      return write("\r");
    }
    if (!verdict.due) {
      ready = false;
      blockedAt = 0;
      return tell(verdict.state);
    }
    if (!composer) {
      // A listener from a running turn carries the first reminder. A retry
      // waits for the listener of a finished turn.
      if (!listener?.writable || listener.destroyed || (verdict.retry && midTurn)) {
        ready = false;
        return blocked(mail);
      }
      // Give an already waiting team_inbox call time to drain the queue first.
      if (!ready) {
        ready = true;
        return;
      }
      ready = false;
      blockedAt = 0;
      listener.end("1");
      listener = undefined;
      policy.sent(mail, now());
      return tell("");
    }
    const full = prompts[composer] + " Continue the team task.";
    const prompt = screen.cols >= full.length + 5 ? full : prompts[composer];
    if (agyBusy || screen.cols < prompt.length + 5 || now() - inputAt < timing.quiet || !atPrompt(screen, composer)) {
      ready = false;
      return blocked(mail);
    }
    if (!ready) {
      ready = true;
      return;
    }
    ready = false;
    blockedAt = 0;
    policy.sent(mail, now());
    tell("");
    pending = prompt;
    seen = false;
    pastedAt = now();
    echoDeadline = pastedAt + timing.echo;
    write("\x1b[200~" + prompt + "\x1b[201~");
  }

  // A locked database or an ending session keeps the current state.
  function sample() {
    try { return unread(); } catch { return undefined; }
  }

  function poll() {
    if (stopped) return;
    const again = () => {
      if (!stopped) timer = setTimeout(poll, echoDeadline ? Math.min(100, timing.poll) : timing.poll);
    };
    const mail = sample();
    // Flush outstanding writes before inspecting xterm, then read the inbox
    // again so that a reminder never follows a drain. Poll only the database
    // while idle, and allow multiple frames for a slow echo.
    if (composer && (mail?.count || echoDeadline || pending)) {
      screen.write("", () => {
        const current = sample();
        if (current) tick(current);
        again();
      });
      return;
    }
    if (mail) tick(mail);
    again();
  }
  let timer = setTimeout(poll, timing.poll);
  return {
    // Only Claude Code subscribes. Its hook says whether a turn is running.
    listen(socket: Socket, turn = false) {
      if (stopped || composer) return socket.end();
      listener?.end();
      listener = socket;
      midTurn = turn;
      socket.once("close", () => { if (listener === socket) listener = undefined; });
      socket.resume();
    },
    input() {
      if (!composer) return;
      inputAt = now();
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
