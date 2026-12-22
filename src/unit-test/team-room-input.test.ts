import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomView } from "../team/dashboard";
import { historyEnd, scrollback } from "../team/pane";
import { RoomTerminal } from "../team/room-terminal";

const start = "\x1b[200~";
const end = "\x1b[201~";
const next = "\x13"; // Ctrl+S
const previous = "\x01"; // Ctrl+A
const ctrlX = "\x18";

// Exercise the actual input path without opening a socket or changing the host TTY.
function setup(left = 8, mouseMode = "vt200", sgrMouse = true, agents = ["claude", "codex-2", "agy"]) {
  const output: Buffer[] = [];
  const actions: string[] = [];
  let followed = 0;
  const sidebar = { clients: new Map([[6, "codex-2"], [7, "agy"]]), stops: new Map([[7, "agy"]]), backRows: new Set([2, 3, 15]), offset: 0 };
  const terminal: RoomTerminal = Object.assign(Object.create(RoomTerminal.prototype), {
    pastePrefix: "", pasting: false,
    pressed: { at: 0, x: 0, y: 0, count: 0 }, copy: (text: string) => actions.push("copy " + text),
    session: { id: agents[0] },
    room: {
      sessions: [...agents.map(id => ({ id, mode: "terminal" })), { id: "worker", mode: "background" }],
      units: [agents[0], "worker", "external", ...agents.slice(1)].map(id => ({ id, client: id.replace(/-\d+$/, "") })),
    },
    socket: { write: (bytes: string | Buffer) => output.push(Buffer.from(bytes)) },
    left,
    sidebar,
    refresh: (_room: unknown, offset: number) => {
      sidebar.offset = offset;
      actions.push("roster " + offset);
    },
    pane: {
      mouseMode, sgrMouse, selecting: false,
      scroll: (n: number) => { actions.push("scroll " + n); return 0; }, follow: () => { followed++; },
      // Stand in for the pane's selection: a press holds it and a drag gives it text.
      press(x: number, y: number, presses: number) {
        this.selecting = true;
        this.text = "";
        actions.push(`press ${x},${y} x${presses}`);
      },
      drag(x: number, y: number) {
        this.text = `to ${x},${y}`;
        actions.push(`drag ${x},${y}`);
      },
      release() {
        this.selecting = false;
        return this.text;
      },
      text: "",
    },
    connect: (top: number) => actions.push("reload " + top),
    switchTo: (id: string) => actions.push("switch " + id),
    back: () => actions.push("back"),
    openCloseMenu: (id?: string) => actions.push(id ? "stop " + id : "open close menu"),
    open: () => actions.push("zoom"),
  });
  const input = (bytes: string | Buffer) => terminal.input(Buffer.from(bytes));
  return { input, actions, sent: () => Buffer.concat(output), terminal, followed: () => followed };
}

describe("agent switching", () => {
  test("Ctrl+Q opens the close menu, a double press passes through and Ctrl+E stays native", () => {
    const { input, actions, sent } = setup();
    input("\x11");
    input("\x11\x11");
    input("\x05");
    input("mixed\x11");
    expect(actions).toEqual(["open close menu"]);
    expect(sent().toString()).toBe("\x11\x05mixed\x11");
  });

  test("Ctrl+S and Ctrl+A cycle through interactive agents, including batched key repeats", () => {
    const { input, actions, sent } = setup();
    input(next);
    input(previous);
    input(next.repeat(2));
    input(previous.repeat(5));
    expect(actions).toEqual(["switch codex-2", "switch agy", "switch agy", "switch codex-2"]);
    expect(sent()).toHaveLength(0);
  });

  test("Ctrl+X gives the next switch key to Claude Code and Codex, across reads or in one read", () => {
    for (const id of ["claude", "codex", "claude-2"]) {
      for (const key of [next, previous, "\x1d"]) {
        const { input, actions, sent } = setup(8, "none", true, [id, "peer"]);
        input(ctrlX);
        expect(sent().toString()).toBe(ctrlX);
        input(key);
        input(ctrlX + key);
        expect(actions).toEqual([]);
        expect(sent().toString()).toBe((ctrlX + key).repeat(2));
        input(key);
        expect(actions).toEqual(["switch peer"]);
      }
    }
  });

  test("Ctrl+X is no prefix in agy or a custom client, where the next switch key still switches", () => {
    for (const id of ["agy", "custom"]) {
      const { input, actions, sent } = setup(8, "none", true, [id, "peer"]);
      input(ctrlX);
      input(next);
      expect(sent().toString()).toBe(ctrlX);
      expect(actions).toEqual(["switch peer"]);
    }
  });

  test("a read that completes a chord goes to the client whole and a new view starts without one", () => {
    const { input, actions, sent, terminal } = setup();
    input(ctrlX);
    input(next.repeat(3));
    expect(sent().toString()).toBe(ctrlX + next.repeat(3));
    input(ctrlX);
    // Opening another agent or toggling the sidebar starts a new connection.
    Object.assign(terminal, { socket: undefined, pane: undefined });
    terminal.dispose();
    Object.assign(terminal, { socket: { write: () => {} }, pane: { mouseMode: "none", follow: () => {} } });
    input(next);
    expect(actions).toEqual(["switch codex-2"]);
  });

  test("the Ctrl+X prefix expires after three seconds even with focus events", () => {
    const clock = spyOn(performance, "now");
    try {
      for (const delay of [2999, 3000, 3001]) {
        const { input, actions, sent } = setup();
        clock.mockReturnValue(100);
        input(ctrlX);
        clock.mockReturnValue(2100);
        input("\x1b[I");
        clock.mockReturnValue(100 + delay);
        input(next);
        expect(sent().toString()).toBe(ctrlX + "\x1b[I" + (delay < 3000 ? next : ""));
        expect(actions).toEqual(delay < 3000 ? [] : ["switch codex-2"]);
      }
    } finally { clock.mockRestore(); }
  });

  test("mouse and focus reports between keystrokes leave the chord pending", () => {
    const { input, actions, sent } = setup(8, "any");
    input(ctrlX);
    input("\x1b[O");
    input("\x1b[<0;12;4M\x1b[<0;12;4m");
    input("\x1b[I");
    input(next);
    input(ctrlX + "\x1b[I\x1b[<35;12;4M");
    input(previous);
    expect(sent().toString()).toBe(ctrlX + "\x1b[O\x1b[<0;4;4M\x1b[<0;4;4m\x1b[I" + next
      + ctrlX + "\x1b[I\x1b[<35;4;4M" + previous);
    expect(actions).toEqual([]);
  });

  test("Escape, arrows, ordinary keys, a second Ctrl+X and pasted data cancel a chord", () => {
    for (const key of ["\x1b", "\x1b[D", "g", ctrlX, start + ctrlX + end]) {
      const { input, actions, sent } = setup();
      input(ctrlX);
      input(key);
      input(next);
      expect(sent().toString()).toBe(ctrlX + key);
      expect(actions).toEqual(["switch codex-2"]);
    }
  });

  test("Ctrl+X in mixed input or a fragmented paste never reserves a switch key", () => {
    const { input, actions, sent } = setup();
    const paste = start + ctrlX + end;
    for (const byte of paste) input(byte);
    input(next);
    input("text" + ctrlX);
    input(next);
    input(ctrlX + "text");
    input(next);
    expect(sent().toString()).toBe(paste + "text" + ctrlX + ctrlX + "text");
    expect(actions).toEqual(["switch codex-2", "switch codex-2", "switch codex-2"]);
  });

  test("Ctrl+G, Ctrl+Q and F7 still control the room after Ctrl+X", () => {
    for (const [key, action] of [["\x07", "back"], ["\x11", "open close menu"], ["\x1b[18~", "zoom"]]) {
      const { input, actions, sent } = setup();
      input(ctrlX);
      input(key);
      input(next);
      expect(sent().toString()).toBe(ctrlX);
      expect(actions).toEqual([action, "switch codex-2"]);
    }
  });

  test("one interactive agent keeps its native shortcuts", () => {
    const { input, actions, sent } = setup(8, "none", true, ["claude"]);
    input(next);
    input(previous);
    expect(sent().toString()).toBe(next + previous);
    expect(actions).toHaveLength(0);
  });

  test("F6, Shift+F6 and ordinary input with control bytes stay with the agent", () => {
    const { input, actions, sent } = setup();
    const keys = ["\x1b[17~", "\x1b[17;2~", "edit" + previous, next + "text"];
    for (const key of keys) input(key);
    expect(sent().toString()).toBe(keys.join(""));
    expect(actions).toHaveLength(0);
  });
});

describe("room terminal mouse input", () => {
  test("the project, room and footer return on left press without leaking the release", () => {
    for (const row of [2, 3, 15]) {
      const { input, actions, sent } = setup();
      input(`\x1b[<2;4;${row}M\x1b[<0;4;${row}m`);
      expect(actions).toHaveLength(0);
      input(`\x1b[<0;4;${row}M\x1b[<0;12;${row}m`);
      expect(actions).toEqual(["back"]);
      expect(sent()).toHaveLength(0);
    }
  });

  test("the sidebar consumes clicks and only switches on a left press on a client", () => {
    const { input, actions, sent } = setup();
    input("\x1b[<0;8;6M\x1b[<0;8;6m");
    input("\x1b[<0;1;1M\x1b[<2;3;6M");
    expect(actions).toEqual(["switch codex-2"]);
    expect(sent()).toHaveLength(0);
  });

  test("the × at the end of a row stops that agent and the rest of the row opens it", () => {
    const { input, actions, sent } = setup();
    input("\x1b[<0;4;7M\x1b[<0;4;7m");
    input("\x1b[<0;7;7M\x1b[<0;7;7m");
    // The row above has none.
    input("\x1b[<0;7;6M\x1b[<0;7;6m");
    expect(actions).toEqual(["switch agy", "stop agy", "switch codex-2"]);
    expect(sent()).toHaveLength(0);
  });

  test("wheel events over the sidebar scroll only the roster and preserve arrow keys", () => {
    const { input, actions, sent } = setup();
    input("\x1b[A\x1b[<65;8;6Mx\x1b[B\x1b[<64;1;6M");
    expect(actions).toEqual(["roster 3", "roster 0"]);
    expect(sent().toString()).toBe("\x1b[Ax\x1b[B");
  });

  test("SGR clicks and drags use client columns and unchanged rows, including the first row", () => {
    const { input, actions, sent } = setup(12, "drag");
    input("a\x1b[<0;13;1M\x1b[<32;18;3M\x1b[<0;18;3mb");
    expect(sent().toString()).toBe("a\x1b[<0;1;1M\x1b[<32;6;3M\x1b[<0;6;3mb");
    expect(actions).toEqual([]);
    const collapsed = setup(0);
    collapsed.input("\x1b[<0;1;2M");
    expect(collapsed.sent().toString()).toBe("\x1b[<0;1;2M");
  });

  // Some terminals send both for one turn on the alternate screen, or an
  // arrow key of either direction for the sideways part of a trackpad swipe.
  test("arrow keys that follow a wheel report never reach the client, in the same read or the next", () => {
    const clock = spyOn(performance, "now");
    try {
      for (const [up, down] of [["\x1b[A", "\x1b[B"], ["\x1bOA", "\x1bOB"]]) {
        const { input, actions, sent } = setup(8, "none");
        clock.mockReturnValue(1000);
        input("\x1b[<64;40;5M" + up.repeat(3) + "\x1b[<65;40;5M" + down);
        clock.mockReturnValue(1004);
        input(down.repeat(2));
        clock.mockReturnValue(1040);
        input(down + "\x1b[<65;3;5M" + down);
        expect(actions).toEqual(["scroll -3", "scroll 3", "roster 3"]);
        expect(sent()).toHaveLength(0);
        // A wheel turn that the client asked to see still arrives once.
        const tracked = setup(8, "vt200");
        tracked.input("\x1b[<64;40;5M" + up.repeat(3));
        expect(tracked.sent().toString()).toBe("\x1b[<64;32;5M");
        // The other direction is no keystroke either, and the pane stays scrolled.
        const drift = setup(8, "none");
        clock.mockReturnValue(3000);
        drift.input("\x1b[<64;40;5M" + down);
        clock.mockReturnValue(3008);
        drift.input(up + down);
        drift.input("\x1b[<65;40;5M" + up + down + up);
        expect(drift.sent()).toHaveLength(0);
        expect(drift.actions).toEqual(["scroll -3", "scroll 3"]);
        expect(drift.followed()).toBe(0);
      }
    } finally { clock.mockRestore(); }
  });

  test("typing returns to the prompt, and the wheel, the mouse, focus changes and room keys do not", () => {
    const { input, followed } = setup(8, "none");
    input("\x1b[<64;40;5M\x1b[A\x1b[A");
    input("\x1b[A");
    input("\x1b[<0;40;5M\x1b[<0;40;5m\x1b[I\x1b[O");
    for (const key of [next, previous, "\x07", "\x11", "\x1b[18~"]) input(key);
    expect(followed()).toBe(0);
    input("a");
    input("\x1b[<0;40;5M\x1b[B");
    expect(followed()).toBe(2);
    // Within one read the later of a keystroke and a wheel turn decides.
    for (const [read, order] of [["\x1b[<64;40;5Ma", ["scroll -3", "follow"]], ["a\x1b[<64;40;5M", ["follow", "scroll -3"]]] as const) {
      const { input, actions, terminal } = setup(8, "none");
      Object.assign(terminal, { pane: { mouseMode: "none", scroll: (n: number) => { actions.push("scroll " + n); return 0; }, follow: () => actions.push("follow") } });
      input(read);
      expect(actions).toEqual([...order]);
    }
  });

  test("arrow keys that the operator presses stay with the client", () => {
    const clock = spyOn(performance, "now");
    try {
      const { input, actions, sent } = setup(8, "none");
      clock.mockReturnValue(1000);
      // A key in between, a click and a late key are no echo.
      input("\x1b[<64;40;5M");
      input("x");
      input("\x1b[A");
      input("\x1b[<0;40;5M\x1b[A");
      input("\x1b[<65;40;5M");
      clock.mockReturnValue(1050);
      input("\x1b[B");
      input("\x1b[A\x1b[B");
      // A paste between a wheel turn and an arrow key separates them.
      input("\x1b[<64;40;5M");
      input(start + "text" + end);
      input("\x1b[A");
      // A key held from just after a wheel turn gets through once the wait has passed.
      clock.mockReturnValue(2000);
      input("\x1b[<64;40;5M");
      for (const time of [2030, 2060, 2090]) {
        clock.mockReturnValue(time);
        input("\x1b[A");
      }
      expect(sent().toString()).toBe("x\x1b[A" + "\x1b[A" + "\x1b[B" + "\x1b[A\x1b[B"
        + start + "text" + end + "\x1b[A" + "\x1b[A".repeat(2));
      expect(actions).toEqual(["scroll -3", "press 32,5 x1", "scroll 3", "scroll -3", "scroll -3"]);
    } finally { clock.mockRestore(); }
  });

  test("a wheel turn between Ctrl+X and its second key leaves the chord pending", () => {
    const { input, actions, sent } = setup(8, "none");
    input(ctrlX);
    input("\x1b[<64;40;5M\x1b[A\x1b[A");
    input("\x1b[A");
    input(next);
    expect(sent().toString()).toBe(ctrlX + next);
    expect(actions).toEqual(["scroll -3"]);
  });

  test("legacy mouse reports and local scrollback also respect the sidebar boundary", () => {
    const legacy = setup(8, "vt200", false);
    legacy.input("\x1b[<0;9;2M\x1b[<0;9;2m");
    expect(legacy.sent()).toEqual(Buffer.from([27, 91, 77, 32, 33, 34, 27, 91, 77, 35, 33, 34]));
    const local = setup(8, "none");
    local.input("\x1b[<64;8;1M\x1b[<64;9;1M\x1b[<65;9;1M");
    expect(local.actions).toEqual(["roster -3", "scroll -3", "scroll 3"]);
    expect(local.sent()).toHaveLength(0);
  });
});

describe("room terminal wheel input", () => {
  test("each report is three lines in both directions, however fast they come", () => {
    const clock = spyOn(performance, "now");
    try {
      const { input, actions, sent } = setup(8, "none");
      [64, 64, 65, 64, 65, 65].forEach((button, i) => {
        clock.mockReturnValue(1000 + i * 4);
        input(`\x1b[<${button};40;5M`);
      });
      // A release report of the wheel, which some terminals send, is no turn.
      input("\x1b[<64;40;5m\x1b[<65;40;5m");
      expect(actions).toEqual(["scroll -3", "scroll -3", "scroll 3", "scroll -3", "scroll 3", "scroll 3"]);
      expect(sent()).toHaveLength(0);
    } finally { clock.mockRestore(); }
  });

  test("the pane reloads with its whole history once a wheel turn reaches the top of the recent part", () => {
    const { input, actions, terminal } = setup(8, "none");
    Object.assign(terminal, { pane: { mouseMode: "none", scroll: (n: number) => { actions.push("scroll " + n); return n < 0 ? 940 : 0; } } });
    input("\x1b[<65;40;5M");
    input("\x1b[<64;40;5M");
    expect(actions).toEqual(["scroll 3", "scroll -3", "reload 940"]);
  });
});

describe("room terminal input cut by a read", () => {
  // A burst of wheel turns fills the read buffer, which then ends anywhere.
  const cases: [name: string, mode: string, bytes: string][] = [
    ["a wheel report and its arrow keys", "none", "a\x1b[<64;40;5M\x1b[A\x1bOA\x1b[<65;40;5M\x1b[Bb"],
    ["a report for a client that tracks the mouse", "any", "\x1b[<0;40;5M\x1b[<35;41;5M\x1b[<0;41;5m\x1b[<65;120;37M"],
    ["keys, focus reports and a paste", "none", "\x1b[A\x1b[1;5C\x1bOB\x1b[I" + start + "\x1b[<64;40;5M" + end + "\x1b[18~"],
  ];
  for (const [name, mode, bytes] of cases) {
    test(`${name} mean the same at every split`, () => {
      const whole = setup(8, mode);
      whole.input(bytes);
      const same = (...pieces: string[]) => {
        // A read of nothing but Escape is the Escape key, which never waits.
        if (pieces.includes("\x1b")) return;
        const cut = setup(8, mode);
        for (const piece of pieces) cut.input(piece);
        expect([pieces, cut.sent().toString(), cut.actions]).toEqual([pieces, whole.sent().toString(), whole.actions]);
      };
      for (let split = 1; split < bytes.length; split++) {
        same(bytes.slice(0, split), bytes.slice(split));
        // In three pieces as well, the middle one a single byte or two.
        for (const middle of [1, 2]) {
          if (split + middle < bytes.length) same(bytes.slice(0, split), bytes.slice(split, split + middle), bytes.slice(split + middle));
        }
      }
    });
  }

  test("an Escape key passes at once, and a sequence that never ends is passed on after a moment", async () => {
    const { input, sent, actions } = setup(8, "none");
    input("\x1b");
    expect(sent().toString()).toBe("\x1b");
    input("x\x1b");
    expect(sent().toString()).toBe("\x1bx");
    input("\x1b[<64;40");
    await Bun.sleep(60);
    expect(sent().toString()).toBe("\x1bx\x1b\x1b[<64;40");
    // What it held back keeps its place before later input.
    input("y\x1b[");
    input("Zz");
    expect(sent().toString()).toBe("\x1bx\x1b\x1b[<64;40y\x1b[Zz");
    expect(actions).toEqual([]);
  });

  test("a report that a read cuts short completes in the view that a click in the same read opened", () => {
    const { input, actions, sent, terminal } = setup(8, "none");
    // A press on a client in the sidebar, then the start of a wheel report.
    input("\x1b[<0;8;6M\x1b[<0;8;6m\x1b[<64;40");
    expect(actions).toEqual(["switch codex-2"]);
    // Opening that client starts a new connection.
    const view = { socket: (terminal as unknown as { socket: unknown }).socket, pane: (terminal as unknown as { pane: unknown }).pane };
    Object.assign(terminal, { socket: undefined, pane: undefined });
    terminal.dispose();
    Object.assign(terminal, view);
    input(";5M");
    expect(actions).toEqual(["switch codex-2", "scroll -3"]);
    expect(sent()).toHaveLength(0);
  });

  test("the start of a key that follows Ctrl+G or a back press goes to the dashboard with the rest of the read", async () => {
    for (const [read, pending] of [["\x07j\x1b[", "j\x1b["], ["\x07\x1bO", "\x1bO"], ["\x1b[<0;4;2M\x1b[<0;4;2", "\x1b[<0;4;2"], ["\x07", ""]]) {
      const { input, sent, terminal } = setup(8, "none");
      const left: string[] = [];
      // The actual way out, which the other tests replace.
      delete (terminal as unknown as { back?: unknown }).back;
      Object.assign(terminal, { leave: (bytes: Buffer) => left.push(bytes.toString("latin1")) });
      input(read);
      expect(left).toEqual([pending]);
      // Nothing is left behind to arrive late.
      await Bun.sleep(40);
      expect(left).toHaveLength(1);
      expect(sent()).toHaveLength(0);
    }
  });
});

describe("room terminal connection", () => {
  test("a pane asks the owner for its history and full screen asks for the screen only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "abg-view-"));
    const headers: string[] = [];
    const server = createServer(socket => { socket.on("data", data => headers.push(data.toString())); });
    await new Promise<void>(done => server.listen(join(dir, "pty"), done));
    const arrived = async (count: number) => {
      for (let i = 0; headers.length < count && i < 100; i++) await Bun.sleep(10);
    };
    // Stand in for the host terminal, and leave its real size as it was.
    const host = spyOn(process.stdout, "write").mockImplementation(() => true);
    const size = (["columns", "rows"] as const).map(key => [key, Object.getOwnPropertyDescriptor(process.stdout, key)] as const);
    const room = { project: "/tmp/project", name: "main", dir, units: [], sessions: [] } as unknown as RoomView;
    let terminal: RoomTerminal | undefined;
    try {
      Object.defineProperty(process.stdout, "columns", { value: 100, configurable: true });
      Object.defineProperty(process.stdout, "rows", { value: 30, configurable: true });
      terminal = new RoomTerminal(room, { id: "claude", pid: 1, socket: join(dir, "pty"), mode: "terminal" }, () => {}, () => {});
      await arrived(1);
      terminal.input(Buffer.from("\x1b[18~"));
      await arrived(2);
      terminal.input(Buffer.from("\x1b[18~"));
      await arrived(3);
      // The sidebar takes 16 of 100 columns.
      expect(headers).toEqual(["open 84 30 history 1000\n", "open 100 30\n", "open 84 30 history 1000\n"]);
    } finally {
      terminal?.dispose();
      host.mockRestore();
      for (const [key, original] of size) {
        if (original) Object.defineProperty(process.stdout, key, original);
        else delete (process.stdout as { columns?: number; rows?: number })[key];
      }
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("room terminal selection", () => {
  test("a drag over a client that does not track the mouse selects, and the release copies", () => {
    const { input, actions, sent, followed } = setup(8, "none");
    input("\x1b[<0;20;5M");
    input("\x1b[<32;21;5M\x1b[<32;30;7M");
    // The button comes up over the sidebar, and the selection still ends.
    input("\x1b[<32;3;6M\x1b[<0;3;6m");
    expect(actions).toEqual(["press 12,5 x1", "drag 13,5", "drag 22,7", "drag -5,6", "copy to -5,6"]);
    // A plain click, and the other buttons, copy nothing.
    actions.length = 0;
    input("\x1b[<0;20;5M\x1b[<0;20;5m\x1b[<2;20;5M\x1b[<34;21;5M\x1b[<2;21;5m\x1b[<1;20;5M\x1b[<1;20;5m");
    expect(actions).toEqual(["press 12,5 x1"]);
    expect(sent()).toHaveLength(0);
    expect(followed()).toBe(0);
  });

  test("a modifier key that goes down during a drag does not strand the selection", () => {
    // Shift is 4, Alt 8 and Ctrl 16 in the button of a report.
    for (const held of [4, 8, 16, 28]) {
      const { input, actions, sent } = setup(8, "none");
      input(`\x1b[<0;20;5M\x1b[<${32 + held};25;5M\x1b[<${held};25;5m`);
      expect(actions).toEqual(["press 12,5 x1", "drag 17,5", "copy to 17,5"]);
      // A press with a modifier belongs to the host terminal and starts nothing.
      input(`\x1b[<${held};20;5M`);
      expect(actions).toHaveLength(3);
      expect(sent()).toHaveLength(0);
    }
  });

  test("a release that the terminal never sent leaves the sidebar usable", () => {
    const { input, actions } = setup(8, "none");
    input("\x1b[<0;20;5M\x1b[<32;21;5M");
    // The button came up outside the window. The next press is a click on a client.
    input("\x1b[<0;8;6M\x1b[<0;8;6m");
    expect(actions).toEqual(["press 12,5 x1", "drag 13,5", "switch codex-2", "copy to 13,5"]);
  });

  test("a second press on the same cell takes the word and a third the line, within 400 ms", () => {
    const clock = spyOn(performance, "now");
    try {
      const { input, actions } = setup(8, "none");
      const press = (time: number, x = 20) => {
        clock.mockReturnValue(time);
        input(`\x1b[<0;${x};5M\x1b[<0;${x};5m`);
      };
      for (const time of [1000, 1200, 1400, 1600]) press(time);
      press(1800, 21);
      press(2300, 21);
      expect(actions).toEqual(["press 12,5 x1", "press 12,5 x2", "press 12,5 x3", "press 12,5 x1", "press 13,5 x1", "press 13,5 x1"]);
    } finally { clock.mockRestore(); }
  });

  test("the history is not reloaded under a selection that is still being made", () => {
    const { input, actions, terminal } = setup(8, "none");
    const pane = (terminal as unknown as { pane: { scroll: (lines: number) => number } }).pane;
    pane.scroll = lines => { actions.push("scroll " + lines); return 500; };
    input("\x1b[<0;20;5M\x1b[<64;20;5M");
    input("\x1b[<0;20;5m\x1b[<64;20;5M");
    expect(actions).toEqual(["press 12,5 x1", "scroll -3", "scroll -3", "reload 500"]);
  });

  test("a client that tracks the mouse keeps its own selection and sees motion only if it asked", () => {
    for (const [mode, motion] of [["x10", false], ["vt200", false], ["drag", true], ["any", true]] as const) {
      const { input, actions, sent } = setup(8, mode);
      input("\x1b[<0;20;5M\x1b[<32;21;5M\x1b[<35;22;5M\x1b[<0;22;5m");
      expect(actions).toEqual([]);
      expect(sent().toString()).toBe("\x1b[<0;12;5M" + (motion ? "\x1b[<32;13;5M\x1b[<35;14;5M" : "") + "\x1b[<0;14;5m");
    }
  });
});

describe("room terminal history", () => {
  test("the top of the recent history reloads the view with all of it, and the screen is never cleared for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "abg-view-"));
    const headers: string[] = [];
    // An owner with 200 lines that opens a pane with the last 60. It has 15
    // more by the time the pane asks for all of them.
    const server = createServer(socket => {
      socket.on("error", () => {});
      socket.once("data", data => {
        const header = data.toString();
        headers.push(header);
        const deep = header.includes(" history " + scrollback);
        const lines = Array.from({ length: deep ? 215 : 60 }, (_, i) => "line-" + (deep ? i : i + 140));
        socket.write(lines.join("\r\n") + historyEnd(deep ? 0 : 140));
      });
    });
    await new Promise<void>(done => server.listen(join(dir, "pty"), done));
    const host = spyOn(process.stdout, "write").mockImplementation(() => true);
    const painted = () => host.mock.calls.map(call => String(call[0])).join("");
    const shows = async (text: string) => {
      for (let i = 0; !painted().includes(text) && i < 200; i++) await Bun.sleep(10);
      return painted().includes(text);
    };
    const size = (["columns", "rows"] as const).map(key => [key, Object.getOwnPropertyDescriptor(process.stdout, key)] as const);
    const room = { project: "/tmp/project", name: "main", dir, units: [], sessions: [] } as unknown as RoomView;
    let terminal: RoomTerminal | undefined;
    try {
      Object.defineProperty(process.stdout, "columns", { value: 100, configurable: true });
      Object.defineProperty(process.stdout, "rows", { value: 30, configurable: true });
      terminal = new RoomTerminal(room, { id: "claude", pid: 1, socket: join(dir, "pty"), mode: "terminal" }, () => {}, () => {});
      expect(await shows("line-199")).toBe(true);
      // Thirty lines sit above the screen: nine turns of three stay below their top.
      terminal.input(Buffer.from("\x1b[<64;50;5M".repeat(9)));
      await Bun.sleep(30);
      expect(headers).toEqual(["open 84 30 history 1000\n"]);
      host.mockClear();
      // The tenth turn reaches the top, and two more arrive while the history loads.
      terminal.input(Buffer.from("\x1b[<64;50;5M".repeat(3)));
      expect(await shows("line-134")).toBe(true);
      expect(headers).toEqual(["open 84 30 history 1000\n", `open 84 30 history ${scrollback}\n`]);
      // The view is where it was, whatever the client has written since.
      expect(painted()).not.toContain("\x1b[2J");
      expect(painted()).not.toContain("line-170");
      expect(painted()).not.toContain("line-133");
      // The whole history is there now, and its top asks for nothing more.
      terminal.input(Buffer.from("\x1b[<64;50;5M".repeat(60)));
      expect(await shows("line-0")).toBe(true);
      await Bun.sleep(30);
      expect(headers).toHaveLength(2);
    } finally {
      terminal?.dispose();
      host.mockRestore();
      for (const [key, original] of size) {
        if (original) Object.defineProperty(process.stdout, key, original);
        else delete (process.stdout as { columns?: number; rows?: number })[key];
      }
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("room terminal bracketed paste", () => {
  test("every split of the end marker restores client navigation and Ctrl+G", () => {
    for (let split = 1; split < end.length; split++) {
      const { input, actions, sent } = setup();
      input(start + "paste" + end.slice(0, split));
      input(end.slice(split));
      input(next);
      input(previous);
      input("\x1d");
      input("\x07");
      expect(sent().toString()).toBe(start + "paste" + end);
      expect(actions).toEqual(["switch codex-2", "switch agy", "switch codex-2", "back"]);
    }
  });

  test("markers split byte by byte keep UTF-8, mouse events and shortcuts inside the paste verbatim", () => {
    const { input, actions, sent } = setup();
    const paste = Buffer.from(start + "→" + next + previous + "\x07\x1d\x11\x1b[<0;4;2M" + end);
    for (const byte of paste) input(Buffer.from([byte]));
    expect(sent()).toEqual(paste);
    expect(actions).toEqual([]);
    input("\x07\x07");
    input("\x1b[18~");
    expect(sent()).toEqual(Buffer.concat([paste, Buffer.from([7])]));
    expect(actions).toEqual(["zoom"]);
  });

  test("F8 reaches the native client after a bracketed paste", () => {
    const { input, actions, sent } = setup();
    const paste = start + "text" + end;
    input(paste);
    input("\x1b[19~");
    expect(sent().toString()).toBe(paste + "\x1b[19~");
    expect(actions).toEqual([]);
  });

  test("another paste and a shortcut can follow a fragmented ending in the same read", () => {
    const { input, actions, sent } = setup();
    input(start + "first" + end.slice(0, -1));
    input("~" + start + next + end + previous);
    input("\x1b");
    expect(sent().toString()).toBe(start + "first" + end + start + next + end + "\x1b");
    expect(actions).toEqual(["switch agy"]);
    input("\x03");
    expect(sent().at(-1)).toBe(3);
  });
});
