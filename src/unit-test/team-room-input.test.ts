import { describe, expect, test } from "bun:test";
import { RoomTerminal } from "../team/room-terminal";

const start = "\x1b[200~";
const end = "\x1b[201~";
const next = "\x13"; // Ctrl+S
const previous = "\x01"; // Ctrl+A

// Exercise the actual input path without opening a socket or changing the host TTY.
function setup(left = 8, mouseMode = "vt200", sgrMouse = true, agents = ["claude", "codex-2", "agy"]) {
  const output: Buffer[] = [];
  const actions: string[] = [];
  const sidebar = { clients: new Map([[6, "codex-2"]]), backRows: new Set([2, 3, 15]), offset: 0 };
  const terminal: RoomTerminal = Object.assign(Object.create(RoomTerminal.prototype), {
    pastePrefix: "", pasting: false,
    session: { id: agents[0] },
    room: {
      sessions: [...agents.map(id => ({ id, mode: "terminal" })), { id: "worker", mode: "background" }],
      units: [agents[0], "worker", "external", ...agents.slice(1)].map(id => ({ id })),
    },
    socket: { write: (bytes: string | Buffer) => output.push(Buffer.from(bytes)) },
    left,
    sidebar,
    refresh: (_room: unknown, offset: number) => {
      sidebar.offset = offset;
      actions.push("roster " + offset);
    },
    pane: { mouseMode, sgrMouse, scroll: (n: number) => actions.push("scroll " + n) },
    switchTo: (id: string) => actions.push("switch " + id),
    back: () => actions.push("back"),
    openCloseMenu: () => actions.push("open close menu"),
    open: () => actions.push("zoom"),
  });
  const input = (bytes: string | Buffer) => terminal.input(Buffer.from(bytes));
  return { input, actions, sent: () => Buffer.concat(output) };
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

  test("wheel events over the sidebar scroll only the roster and preserve arrow keys", () => {
    const { input, actions, sent } = setup();
    input("\x1b[<65;8;6M\x1b[A\x1b[<64;1;6M\x1b[B");
    expect(actions).toEqual(["roster 3", "roster 0"]);
    expect(sent().toString()).toBe("\x1b[A\x1b[B");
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
