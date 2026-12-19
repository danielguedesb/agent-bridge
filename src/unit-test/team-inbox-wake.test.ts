import { afterEach, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { atPrompt, watchInbox } from "../team/inbox-wake";

let screen: Terminal;
afterEach(() => screen.dispose());

function render(prompt: string, cursor = 2, above = "", below = "? for shortcuts") {
  const rule = "─".repeat(90);
  const frame = [above, rule, prompt, rule, below].join("\r\n");
  return new Promise<void>(resolve => screen.write("\x1b[?2004h\x1b[2J\x1b[H" + frame + "\x1b[3;" + (cursor + 1) + "H", resolve));
}
const codex = "› \x1b[2mAsk Codex to do anything\x1b[0m";
const agy = "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";

test("only an idle single-line composer is eligible, including native placeholders", async () => {
  screen = new Terminal({ cols: 90, rows: 24, allowProposedApi: true });
  await render(codex);
  expect(atPrompt(screen, "codex")).toBeTrue();
  expect(atPrompt(screen, "agy")).toBeFalse();
  for (const draft of ["› Ask Codex to do anything", "›     ", "› draft", "› 1. Yes, proceed (y)"]) {
    await render(draft);
    expect(atPrompt(screen, "codex")).toBeFalse();
  }
  for (const busy of ["• Working (7s • esc to interrupt)", "  ↳ queued 2", "Enter to confirm"]) {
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

test("cancel a pending submit on operator input even when the exact paste is still visible", async () => {
  screen = new Terminal({ cols: 90, rows: 24, allowProposedApi: true });
  await render(codex);
  const writes: string[] = [];
  let pasted!: () => void;
  const first = new Promise<void>(resolve => { pasted = resolve; });
  const wake = watchInbox("codex", screen, () => 1, bytes => {
    writes.push(bytes);
    pasted();
  });
  try {
    await first;
    wake.input();
    const text = writes[0].slice(6, -6);
    await render("› " + text, 2 + text.length);
    await Bun.sleep(700);
    expect(writes).toEqual(["\x1b[200~" + text + "\x1b[201~"]);
  } finally { wake.stop(); }
});

test("busy agy, messages already handled on launch, and drained inboxes cause no input", async () => {
  screen = new Terminal({ cols: 90, rows: 24, allowProposedApi: true });
  await render(agy);
  const writes: string[] = [];
  let latest = 5;
  const wake = watchInbox("agy", screen, () => latest, bytes => writes.push(bytes), 5);
  try {
    await Bun.sleep(2200);
    screen.write("\x1b]2;Antigravity · busy\x07");
    latest = 6;
    await Bun.sleep(1200);
    latest = 0;
    screen.write("\x1b]2;Antigravity · idle\x07");
    await Bun.sleep(1100);
    expect(writes).toEqual([]);
  } finally { wake.stop(); }
}, 8000);
