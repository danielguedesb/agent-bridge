import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { answersDialog, watchActivity, watchDialogs } from "../team/activity";
import type { State } from "../team/store";

describe("agent activity", () => {
  let now = 0;
  let states: State[];
  let locked = false;
  let activity: ReturnType<typeof watchActivity>;

  beforeEach(() => {
    now = 100_000;
    states = [];
    locked = false;
    activity = watchActivity(state => { if (!locked) states.push(state); return !locked; }, () => now);
  });
  afterEach(() => activity.stop());

  function run(seconds: number, output = false) {
    for (let i = 0; i < seconds; i++) {
      now += 1000;
      if (output) activity.output();
      activity.tick();
    }
  }

  test("steady output means a running turn, a single redraw or typing does not", () => {
    expect(states).toEqual(["idle"]);
    run(1, true);
    run(6);
    for (let i = 0; i < 20; i++) {
      now += 300;
      activity.input(Buffer.from("a"));
      activity.output();
      activity.tick();
    }
    expect(states).toEqual(["idle"]);
    run(4, true);
    expect(states).toEqual(["idle", "working"]);
    // A pause between two tools is still the same turn.
    run(3);
    run(1, true);
    expect(states).toEqual(["idle", "working"]);
    run(6);
    expect(states).toEqual(["idle", "working", "idle"]);
  });

  test("only the client's own signal means that it waits, however long it stays silent", () => {
    run(4, true);
    run(600);
    expect(states).toEqual(["idle", "working", "idle"]);
    activity.ask(true);
    run(30);
    run(5, true);
    expect(states.at(-1)).toBe("asking");
    activity.input(Buffer.from("\x1b[B"));
    expect(states.at(-1)).toBe("asking");
    activity.input(Buffer.from("\r"));
    expect(states.at(-1)).not.toBe("asking");
  });

  test("the end of a turn clears an old question at once", () => {
    run(4, true);
    activity.ask(true);
    activity.done();
    expect(states).toEqual(["idle", "working", "asking", "idle"]);
  });

  test("a state that could not be written is written again", () => {
    locked = true;
    activity.ask(true);
    expect(states).toEqual(["idle"]);
    locked = false;
    run(1);
    expect(states).toEqual(["idle", "asking"]);
  });

  test("keys that can answer a dialog are told apart from arrows and terminal reports", () => {
    for (const key of ["\r", "\x1b", "\x03", "y", "2", "\x1b[13u", "\x1b[27;1u", "\x1b[200~yes\x1b[201~", "é"]) {
      expect([key, answersDialog(Buffer.from(key))]).toEqual([key, true]);
    }
    for (const report of ["\x1b[A", "\x1bOB", "\x1b[1;2C", "\x1b[I", "\x1b[O", "\x1b[<65;3;4M", "\x1b[12;4R", "\x1b[?1u",
      "\x1b[?62;22c", "\x1b[?2026;2$y", "\x1b]11;rgb:1f/1f/22\x07", "\x1bP>|Term 1\x1b\\"]) {
      expect([report, answersDialog(Buffer.from(report))]).toEqual([report, false]);
    }
  });
});

describe("dialog signals", () => {
  async function signals(client: string, output: string) {
    const screen = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const seen: boolean[] = [];
    watchDialogs(client, screen, open => seen.push(open));
    await new Promise<void>(done => screen.write(output, done));
    screen.dispose();
    return seen;
  }

  test("each client is read by its own signal", async () => {
    expect(await signals("codex", "\x1b]9;Approval requested: rm build\x07")).toEqual([true]);
    expect(await signals("codex", "\x1b]9;4;3;0\x07\x07")).toEqual([]);
    expect(await signals("claude", "\x1b]9;Claude needs your attention\x07\x07")).toEqual([]);
    expect(await signals("agy", "\x1b]0;Antigravity · asking\x07\x1b]0;Antigravity · busy\x07")).toEqual([true, false]);
    expect(await signals("agy", "\x1b]0;my shell\x07\x07")).toEqual([]);
    expect(await signals("other", "\x07\x1b]777;notify;Build;done\x07")).toEqual([true, true]);
  });
});
