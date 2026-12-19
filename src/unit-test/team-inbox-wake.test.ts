import { afterEach, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import type { Socket } from "node:net";
import { atPrompt, WAKE, wakePolicy, watchInbox, type Unread, type WakeTiming } from "../team/inbox-wake";

let screen: Terminal;
let wake: ReturnType<typeof watchInbox> | undefined;
afterEach(() => {
  wake?.stop();
  wake = undefined;
  screen?.dispose();
});

const rule = "─".repeat(90);
function render(prompt: string, cursor = 2, above = "", below = "? for shortcuts", bottom = rule) {
  const frame = [above, rule, prompt, bottom, below].join("\r\n");
  return new Promise<void>(resolve => screen.write("\x1b[?2004h\x1b[2J\x1b[H" + frame + "\x1b[3;" + (cursor + 1) + "H", resolve));
}
const open = () => { screen = new Terminal({ cols: 90, rows: 24, allowProposedApi: true }); };
const codex = "› \x1b[2mAsk Codex to do anything\x1b[0m";
const agy = "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
const working = "• Working (7s • esc to interrupt)";
const none: Unread = { count: 0, oldest: 0, latest: 0 };
const mail = (latest: number, oldest = latest, count = latest - oldest + 1): Unread => ({ count, oldest, latest });
// Short real delays keep these tests fast. The policy tests use a fake clock.
const fast: WakeTiming = { ...WAKE, poll: 20, quiet: 60, echo: 400, resume: 250, retry: [200, 400], waiting: 300 };
const patient: WakeTiming = { ...fast, retry: [60_000, 60_000] };

async function until(done: () => boolean, label: string, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!done()) {
    if (Date.now() > end) throw new Error("Timeout waiting for " + label);
    await Bun.sleep(10);
  }
}

// The Claude hook holds a socket open. Closing it with "1" is the reminder.
function hook() {
  const socket = {
    writable: true, destroyed: false, sent: undefined as string | undefined,
    end(data?: string) { this.sent = data ?? ""; this.writable = false; },
    once() {}, resume() {},
  };
  return socket as typeof socket & Socket;
}

test("only an idle single-line composer is eligible, including native placeholders", async () => {
  open();
  await render(codex);
  expect(atPrompt(screen, "codex")).toBeTrue();
  expect(atPrompt(screen, "agy")).toBeFalse();
  for (const draft of ["› Ask Codex to do anything", "›     ", "› draft", "› 1. Yes, proceed (y)"]) {
    await render(draft);
    expect(atPrompt(screen, "codex")).toBeFalse();
  }
  for (const busy of [working, "  ↳ queued 2", "Enter to confirm"]) {
    await render(codex, 2, busy);
    expect(atPrompt(screen, "codex")).toBeFalse();
  }
  await render(codex, 2, "", "  ? / esc close");
  expect(atPrompt(screen, "codex")).toBeFalse();
  await render(agy, 2, "esc to dismiss");
  expect(atPrompt(screen, "agy")).toBeTrue();
  await render("> ", 2, "", "esc to cancel");
  expect(atPrompt(screen, "agy")).toBeFalse();
  await render("> Hello", 2);
  expect(atPrompt(screen, "agy")).toBeFalse();
  await render("> Hello", 7, "", "auto");
  expect(atPrompt(screen, "agy", "Hello")).toBeTrue();
  expect(atPrompt(screen, "agy", "World")).toBeFalse();
  await render("> Hello", 6);
  expect(atPrompt(screen, "agy", "Hello")).toBeFalse();
});

test("every agy mode, a truncated hint and an indicator on the divider keep an idle prompt eligible", async () => {
  open();
  for (const hint of [
    "Plan mode: research & plan only (shift+tab to cycle)",
    "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
    "Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)",
    "Auto mode: edits & safe commands auto-appro",
  ]) {
    await render("> " + hint);
    expect(atPrompt(screen, "agy")).toBeTrue();
  }
  await render(agy, 2, "", "? for shortcuts", "─".repeat(70) + " ctx 42% ─");
  expect(atPrompt(screen, "agy")).toBeTrue();
  // A draft loses the shortcuts footer, even when it reads like a hint.
  await render("> Plan mode: draft", 2, "", "");
  expect(atPrompt(screen, "agy")).toBeFalse();
  await render(agy, 2, "", "? for shortcuts", "ctx 42% " + rule);
  expect(atPrompt(screen, "agy")).toBeFalse();
});

test("unread mail gets one reminder and two spaced retries, then stalls until something changes", () => {
  const policy = wakePolicy(WAKE, 0);
  expect(policy.check(none, 0)).toEqual({ due: false, retry: false, state: "" });
  expect(policy.check(mail(1), 0)).toEqual({ due: true, retry: false, state: "" });
  policy.sent(mail(1), 0);
  expect(policy.check(mail(1), 29_999).due).toBeFalse();
  expect(policy.check(mail(1), 30_000)).toEqual({ due: true, retry: true, state: "" });
  policy.sent(mail(1), 30_000);
  expect(policy.check(mail(1), 149_999).due).toBeFalse();
  expect(policy.check(mail(1), 150_000).due).toBeTrue();
  policy.sent(mail(1), 150_000);
  // Nothing more for the same mail, however long it waits.
  expect(policy.check(mail(1), 9_000_000)).toEqual({ due: false, retry: true, state: "stalled: 1 unread after 3 reminders" });
  // New mail starts over at once, and so does a partial drain.
  expect(policy.check(mail(2, 1), 9_000_000)).toEqual({ due: true, retry: false, state: "" });
  policy.sent(mail(2, 1), 9_000_000);
  expect(policy.check(mail(2, 1), 9_000_001).due).toBeFalse();
  expect(policy.check(mail(2), 9_000_001)).toEqual({ due: true, retry: false, state: "" });
  expect(policy.check(none, 9_000_002)).toEqual({ due: false, retry: false, state: "" });
});

test("a launch prompt counts as the first reminder for mail that was already waiting", () => {
  const policy = wakePolicy(WAKE, 1000, mail(4, 3));
  expect(policy.check(mail(4, 3), 2000).due).toBeFalse();
  expect(policy.check(mail(4, 3), 31_000)).toEqual({ due: true, retry: true, state: "" });
  expect(wakePolicy(WAKE, 1000, none).check(mail(1), 1000)).toEqual({ due: true, retry: false, state: "" });
});

test("a launch prompt counts toward the reminder budget", () => {
  const policy = wakePolicy(WAKE, 0, mail(1));
  for (let id = 2; id <= WAKE.budget; id++) {
    expect(policy.check(mail(id, 1), id).due).toBeTrue();
    policy.sent(mail(id, 1), id);
  }
  expect(policy.check(mail(WAKE.budget + 1, 1), 100).state).toBe("paused: 8 reminders in 10 min");
});

test("a rolling budget pauses a runaway conversation and resumes by itself", () => {
  const policy = wakePolicy(WAKE, 0);
  let at = 0;
  for (let id = 1; id <= WAKE.budget; id++, at += 1000) {
    expect(policy.check(mail(id), at).due).toBeTrue();
    policy.sent(mail(id), at);
  }
  const next = mail(WAKE.budget + 1);
  expect(policy.check(next, at)).toEqual({ due: false, retry: false, state: "paused: 8 reminders in 10 min" });
  expect(policy.check(next, WAKE.window - 1).due).toBeFalse();
  expect(policy.check(next, WAKE.window)).toEqual({ due: true, retry: false, state: "" });
});

test("operator input cancels a pending submit, and the stranded reminder is submitted soon after", async () => {
  open();
  await render(codex);
  const writes: string[] = [];
  // Finishing a paste is part of the same attempt. It must not wait for a retry.
  wake = watchInbox("codex", screen, () => mail(1), bytes => writes.push(bytes), { timing: patient });
  await until(() => writes.length === 1, "paste");
  wake.input();
  const text = writes[0].slice(6, -6);
  expect(writes[0]).toBe("\x1b[200~" + text + "\x1b[201~");
  await render("› " + text, 2 + text.length);
  // The exact echo is visible, but the operator touched the terminal.
  await Bun.sleep(150);
  expect(writes).toHaveLength(1);
  await until(() => writes.length === 2, "stranded reminder", 1500);
  expect(writes[1]).toBe("\r");
  // One Enter for one paste, even if the client ignores it.
  await Bun.sleep(600);
  expect(writes).toHaveLength(2);
});

test("a reminder that the operator replaced is never submitted, even when the same text returns", async () => {
  open();
  const writes: string[] = [];
  for (const replacement of ["› my own draft", codex]) {
    await render(codex);
    writes.length = 0;
    wake = watchInbox("codex", screen, () => mail(1), bytes => writes.push(bytes), { timing: patient });
    await until(() => writes.length === 1, "paste");
    wake.input();
    const text = writes[0].slice(6, -6);
    await render("› " + text, 2 + text.length);
    await Bun.sleep(80);
    wake.input();
    await render(replacement, replacement === codex ? 2 : replacement.length);
    await Bun.sleep(80);
    // A recalled history line or a retyped reminder is the operator's draft.
    wake.input();
    await render("› " + text, 2 + text.length);
    await Bun.sleep(700);
    wake.stop();
    expect(writes).toHaveLength(1);
  }
});

test("new mail replaces a stalled verdict at once, even while it cannot be delivered", async () => {
  open();
  let unread = mail(1);
  const states: string[] = [];
  wake = watchInbox("claude", screen, () => unread, () => {},
    { timing: { ...fast, retry: [] }, report: state => { states.push(state); } });
  const first = hook();
  wake.listen(first);
  await until(() => first.sent === "1", "reminder");
  await until(() => !!states.at(-1)?.startsWith("stalled: 1 unread"), "stalled state");
  unread = mail(2, 1);
  await until(() => states.at(-1) === "", "cleared state", 250);
});

test("a draft that only reads like the reminder is never submitted", async () => {
  open();
  const writes: string[] = [];
  for (const text of ["Check team_status and team_inbox. Continue the team task.", "Check team_status and team_inbox."]) {
    await render("› " + text, 2 + text.length);
    wake = watchInbox("codex", screen, () => mail(1), bytes => writes.push(bytes), { timing: fast });
    await Bun.sleep(700);
    wake.stop();
  }
  expect(writes).toEqual([]);
});

test("a reminder is not submitted after the inbox was read, and a late echo still is", async () => {
  open();
  await render(codex);
  const writes: string[] = [];
  let unread = mail(1);
  wake = watchInbox("codex", screen, () => unread, bytes => writes.push(bytes), { timing: { ...patient, echo: 150 } });
  await until(() => writes.length === 1, "paste");
  unread = none;
  // The echo arrives after its deadline and after someone else read the mail.
  await Bun.sleep(250);
  const text = writes[0].slice(6, -6);
  await render("› " + text, 2 + text.length);
  await Bun.sleep(500);
  expect(writes).toHaveLength(1);
  // New mail finishes the reminder that is already in the composer.
  unread = mail(2);
  await until(() => writes.length === 2, "submit for new mail", 1500);
  expect(writes[1]).toBe("\r");
  // That was the reminder for the new mail. The next one waits for a retry.
  await render(codex);
  await Bun.sleep(400);
  expect(writes).toHaveLength(2);
});

test("an operator draft that extends the reminder is never submitted", async () => {
  open();
  await render(codex);
  const writes: string[] = [];
  wake = watchInbox("codex", screen, () => mail(1), bytes => writes.push(bytes), { timing: fast });
  await until(() => writes.length === 1, "paste");
  wake.input();
  const draft = writes[0].slice(6, -6) + " and more";
  await render("› " + draft, 2 + draft.length);
  await Bun.sleep(900);
  expect(writes).toHaveLength(1);
});

test("the inbox is read again once the screen has settled, so a reminder never follows a drain", async () => {
  open();
  await render(codex);
  const writes: string[] = [];
  let reads = 0;
  // Each poll reads before and after the screen flush. The agent drains its
  // inbox between the two reads of the second poll, which would have pasted.
  wake = watchInbox("codex", screen, () => ++reads <= 3 ? mail(1) : none, bytes => writes.push(bytes),
    { timing: { ...fast, quiet: 0 } });
  await Bun.sleep(300);
  expect(reads).toBeGreaterThan(4);
  expect(writes).toEqual([]);
});

test("a failed inbox read does not cancel a submit", async () => {
  open();
  await render(codex);
  const writes: string[] = [];
  let locked = false;
  wake = watchInbox("codex", screen, () => {
    if (locked) throw new Error("database is locked");
    return mail(1);
  }, bytes => writes.push(bytes), { timing: { ...patient, echo: 2000 } });
  await until(() => writes.length === 1, "paste");
  locked = true;
  const text = writes[0].slice(6, -6);
  await render("› " + text, 2 + text.length);
  await Bun.sleep(120);
  expect(writes).toHaveLength(1);
  locked = false;
  await until(() => writes.length === 2, "submit");
  expect(writes[1]).toBe("\r");
});

test("busy agy, mail covered by a launch prompt and drained inboxes cause no input", async () => {
  open();
  await render(agy);
  const writes: string[] = [];
  let unread = mail(5);
  wake = watchInbox("agy", screen, () => unread, bytes => writes.push(bytes), { timing: patient, launched: unread });
  await Bun.sleep(250);
  screen.write("\x1b]2;Antigravity · busy\x07");
  unread = mail(6, 5);
  await Bun.sleep(250);
  unread = none;
  screen.write("\x1b]2;Antigravity · idle\x07");
  await Bun.sleep(250);
  expect(writes).toEqual([]);
  // A title without a state must not keep the last one.
  screen.write("\x1b]2;Antigravity · busy\x07");
  screen.write("\x1b]2;Antigravity\x07");
  unread = mail(7);
  await until(() => writes.length === 1, "paste after a title without state");
  expect(writes[0]).toContain("team_inbox");
});

test("Claude is reminded again when a turn ends with unread mail, but never from inside a running turn", async () => {
  open();
  let unread = mail(1);
  const states: string[] = [];
  wake = watchInbox("claude", screen, () => unread, () => {}, { timing: fast, report: state => { states.push(state); } });
  const first = hook();
  wake.listen(first);
  await until(() => first.sent === "1", "first reminder");
  // The woken turn subscribes from its prompt. It must not receive a retry.
  const running = hook();
  wake.listen(running, true);
  await Bun.sleep(fast.retry[0] + 150);
  expect(running.sent).toBeUndefined();
  const stopped = hook();
  wake.listen(stopped);
  expect(running.sent).toBe("");
  await until(() => stopped.sent === "1", "retry after the turn");
  const again = hook();
  wake.listen(again);
  await until(() => again.sent === "1", "second retry");
  const last = hook();
  wake.listen(last);
  await until(() => states.at(-1) === "stalled: 1 unread after 3 reminders", "stalled state");
  await Bun.sleep(150);
  expect(last.sent).toBeUndefined();
  // New mail reaches even a listener from a running turn.
  const prompt = hook();
  wake.listen(prompt, true);
  unread = mail(2, 1);
  await until(() => prompt.sent === "1", "reminder for new mail");
  unread = none;
  await until(() => states.at(-1) === "", "cleared state");
});

test("mail left behind by a full inbox batch is announced without waiting for a retry", async () => {
  open();
  let unread = mail(21, 1);
  wake = watchInbox("claude", screen, () => unread, () => {}, { timing: patient });
  const first = hook();
  wake.listen(first);
  await until(() => first.sent === "1", "first reminder");
  unread = mail(21);
  const next = hook();
  wake.listen(next);
  await until(() => next.sent === "1", "reminder for the rest", 1000);
});

test("an undeliverable reminder becomes visible, and a rejected report is published again", async () => {
  open();
  const states: string[] = [];
  let accept = false;
  wake = watchInbox("claude", screen, () => mail(3, 1), () => {}, {
    timing: fast,
    report: state => {
      if (accept) states.push(state);
      return accept;
    },
  });
  await Bun.sleep(fast.waiting + 150);
  expect(states).toEqual([]);
  accept = true;
  await until(() => states.length === 1, "waiting state");
  expect(states[0]).toBe("waiting 0m: 3 unread, turn in progress or interrupted");
});
