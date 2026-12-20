import { afterEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { copy, covers, rowAt, textBetween, wordAt } from "../team/selection";

const point = (line: number, column: number) => ({ line, column });

test("selection covers a stream of cells including both ends in either direction", () => {
  const start = point(2, 5), end = point(4, 1);
  for (const [a, b] of [[start, end], [end, start]]) {
    expect(covers(a, b, 2, 4)).toBeFalse();
    expect(covers(a, b, 2, 5)).toBeTrue();
    expect(covers(a, b, 3, 0)).toBeTrue();
    expect(covers(a, b, 3, 80)).toBeTrue();
    expect(covers(a, b, 4, 1)).toBeTrue();
    expect(covers(a, b, 4, 2)).toBeFalse();
  }
  expect(covers(start, start, 2, 5)).toBeTrue();
  expect(covers(start, start, 2, 6)).toBeFalse();
  expect(covers(point(2, 9), start, 2, 7)).toBeTrue();
});

describe("terminal selection", () => {
  let screen: Terminal;

  async function render(text: string, cols = 8, rows = 3, scrollback = 20) {
    screen = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
    await new Promise<void>(done => screen.write(text, done));
    return screen.buffer.active;
  }

  afterEach(() => screen.dispose());

  test("a partial row keeps interior spaces and clamps columns to the last cell", async () => {
    const buffer = await render("foo  bar");
    expect(textBetween(buffer, point(0, 6), point(0, 2))).toBe("o  ba");
    expect(textBetween(buffer, point(0, 5), point(0, 90))).toBe("bar");
    expect(textBetween(buffer, point(0, 20), point(0, 40))).toBe("r");
    expect(textBetween(buffer, point(0, -4), point(0, 4))).toBe("foo  ");
  });

  test("a selection keeps written spaces but drops unwritten cells at either a partial or full row end", async () => {
    const buffer = await render("  foo bar\r\nabc \x1b[3Cz\r\nend  ", 12);
    expect(textBetween(buffer, point(0, 2), point(0, 5))).toBe("foo ");
    expect(textBetween(buffer, point(0, 1), point(0, 0))).toBe("  ");
    expect(textBetween(buffer, point(1, 0), point(1, 6))).toBe("abc ");
    expect(textBetween(buffer, point(1, 0), point(1, 7))).toBe("abc    z");
    expect(textBetween(buffer, point(2, 0), point(2, 11))).toBe("end  ");
  });

  test("soft wraps keep trailing spaces, hard breaks keep blank lines and trim padding", async () => {
    const buffer = await render("abc   def   hi  \r\n\r\n x   ", 6);
    const start = point(0, 1), end = point(4, 5);
    expect(textBetween(buffer, start, end)).toBe("bc   def   hi  \n\n x   ");
    expect(textBetween(buffer, end, start)).toBe("bc   def   hi  \n\n x   ");
    expect(textBetween(buffer, point(1, 0), point(2, 0))).toBe("def   h");
  });

  test("either cell of a wide glyph copies it once, alongside emoji and combining marks", async () => {
    const buffer = await render("x日本語😀e\u0301!", 14);
    expect(textBetween(buffer, point(0, 1), point(0, 1))).toBe("日");
    expect(textBetween(buffer, point(0, 2), point(0, 2))).toBe("日");
    expect(textBetween(buffer, point(0, 5), point(0, 2))).toBe("日本語");
    expect(textBetween(buffer, point(0, 6), point(0, 13))).toBe("語😀e\u0301!");
  });

  test("the empty cell before a wrapped wide glyph is skipped from either side", async () => {
    const buffer = await render("abcd日", 5);
    const first = point(0, 0), last = point(1, 1);
    expect(textBetween(buffer, first, last)).toBe("abcd日");
    expect(textBetween(buffer, last, first)).toBe("abcd日");
    expect(textBetween(buffer, point(0, 4), point(1, 0))).toBe("日");
    for (const at of [first, point(0, 4), last]) {
      expect(wordAt(buffer, at)).toEqual([first, last]);
    }
  });

  test("a written space before a wrapped wide glyph still separates words", async () => {
    const buffer = await render("abcd 日", 5);
    expect(textBetween(buffer, point(0, 0), point(1, 1))).toBe("abcd 日");
    expect(wordAt(buffer, point(0, 3))).toEqual([point(0, 0), point(0, 3)]);
    expect(wordAt(buffer, point(1, 0))).toEqual([point(1, 0), point(1, 1)]);
  });

  test("absolute line numbers include scrollback and skip missing rows", async () => {
    const buffer = await render("old\r\npast\r\nvisible\r\nbottom", 8, 2);
    expect(buffer.viewportY).toBe(2);
    expect(textBetween(buffer, point(0, 1), point(1, 2))).toBe("ld\npas");
    expect(textBetween(buffer, point(-2, 7), point(1, 2))).toBe("old\npas");
    expect(textBetween(buffer, point(99, 0), point(2, 3))).toBe("ible\nbottom");
    expect(textBetween(buffer, point(4, 0), point(9, 0))).toBe("");
  });

  test("evicting a wrapped row never joins the oldest and newest text", async () => {
    const buffer = await render("dead1234abCD\r\nWXYZmore", 4, 2, 2);
    expect(buffer.length).toBe(4);
    expect(wordAt(buffer, point(0, 3))).toEqual([point(0, 0), point(1, 3)]);
    expect(wordAt(buffer, point(3, 0))).toEqual([point(2, 0), point(3, 3)]);
    expect(rowAt(buffer, point(3, 2))).toEqual([point(2, 0), point(3, 3)]);
    expect(textBetween(buffer, point(-1, 2), point(4, 1))).toBe("1234abCD\nWXYZmore");
  });

  test("a word continues across wrapped rows in both directions but stops at a hard break", async () => {
    const buffer = await render(" abcdefghijkl z\r\nnext", 5);
    for (const at of [point(0, 1), point(1, 3), point(2, 2)]) {
      expect(wordAt(buffer, at)).toEqual([point(0, 1), point(2, 2)]);
    }
    expect(wordAt(buffer, point(2, 4))).toEqual([point(2, 4), point(2, 4)]);
    expect(wordAt(buffer, point(3, 0))).toEqual([point(3, 0), point(3, 3)]);
  });

  test("a word includes punctuation and wide cells, a blank selects only itself", async () => {
    const buffer = await render(" a-日語 ", 10);
    for (const column of [1, 3, 4, 6]) {
      const word = wordAt(buffer, point(0, column));
      expect(word).toEqual([point(0, 1), point(0, 6)]);
      expect(textBetween(buffer, ...word)).toBe("a-日語");
    }
    for (const column of [0, 7, 9]) {
      const blank = point(0, column);
      expect(wordAt(buffer, blank)).toEqual([blank, blank]);
    }
  });

  test("a logical row includes all wraps and ends at the last cell even after short text", async () => {
    const buffer = await render("first\r\nabcdefghijk\r\nend", 5);
    for (const line of [1, 2, 3]) {
      const row = rowAt(buffer, point(line, 2));
      expect(row).toEqual([point(1, 0), point(3, 4)]);
      expect(textBetween(buffer, ...row)).toBe("abcdefghijk");
    }
    expect(rowAt(buffer, point(4, 2))).toEqual([point(4, 0), point(4, 4)]);
  });
});

describe("copy selection", () => {
  const text = "日本語 😀\n";
  const osc = "\x1b]52;c;5pel5pys6KqeIPCfmIAK\x07";

  type Env = Record<string, string | undefined>;
  const displays = { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" };

  function run(platform: NodeJS.Platform, tools: string[], env: Env = displays, input = text) {
    const checked: string[] = [], written: string[] = [];
    const calls: { command: string[]; stdin: string; env: Env }[] = [];
    copy(input, bytes => written.push(bytes), platform, name => {
      checked.push(name);
      return tools.includes(name) ? "/bin/" + name : null;
    }, (command, options) => calls.push({ command, stdin: options.stdin.toString(), env: options.env }), env);
    return { checked, written, calls };
  }

  test("macOS uses pbcopy with a UTF-8 locale even if the caller set LC_ALL", () => {
    const env = { LC_ALL: "C", LC_CTYPE: "C", PATH: "/bin" };
    expect(run("darwin", ["wl-copy"], env)).toEqual({
      checked: [], written: [], calls: [{ command: ["pbcopy"], stdin: text, env: { LC_CTYPE: "UTF-8", PATH: "/bin" } }],
    });
    expect(env).toEqual({ LC_ALL: "C", LC_CTYPE: "C", PATH: "/bin" });
  });

  test("other platforms use the first available clipboard tool and pass the text on stdin", () => {
    const tools = ["wl-copy", "xclip", "xsel"];
    const commands = [["/bin/wl-copy"], ["/bin/xclip", "-selection", "clipboard"], ["/bin/xsel", "--clipboard", "--input"]];
    for (const [index, command] of commands.entries()) {
      expect(run("linux", tools.slice(index))).toEqual({
        checked: tools.slice(0, index + 1), written: [], calls: [{ command, stdin: text, env: displays }],
      });
    }
  });

  test("only tools with a matching display are tried, even when all are installed", () => {
    const tools = ["wl-copy", "xclip", "xsel"];
    const x11 = { DISPLAY: ":1", LC_ALL: "C" };
    expect(run("linux", tools, x11)).toEqual({
      checked: ["xclip"], written: [], calls: [{ command: ["/bin/xclip", "-selection", "clipboard"], stdin: text, env: x11 }],
    });
    expect(run("linux", ["xclip", "xsel"], { WAYLAND_DISPLAY: "wayland-1" })).toEqual({
      checked: ["wl-copy"], written: [osc], calls: [],
    });
    for (const env of [{}, { WAYLAND_DISPLAY: "", DISPLAY: "" }]) {
      expect(run("linux", tools, env)).toEqual({ checked: [], written: [osc], calls: [] });
    }
  });

  test("with no tool the host receives UTF-8 text via OSC 52", () => {
    expect(run("win32", [])).toEqual({ checked: ["wl-copy", "xclip", "xsel"], written: [osc], calls: [] });
  });

  test("empty text does nothing", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(run(platform, ["wl-copy"], displays, "")).toEqual({ checked: [], written: [], calls: [] });
    }
  });

  test("a failed launch falls back to the terminal and a failed write cannot break the room", () => {
    const written: string[] = [];
    const fail = () => { throw new Error("unavailable"); };
    copy(text, bytes => written.push(bytes), "darwin", () => null, fail, {});
    expect(written).toEqual([osc]);
    expect(() => copy(text, fail, "linux", fail, fail, displays)).not.toThrow();
  });
});
