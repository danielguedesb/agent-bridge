import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { Pane } from "../team/pane";

describe("dashboard terminal pane", () => {
  let pane: Pane;
  let outer: Terminal;
  let frames: string[];
  let replies: string[];
  let painted: (() => void) | undefined;
  let left: number;

  beforeEach(() => {
    frames = [];
    replies = [];
    left = 8;
    outer = new Terminal({ cols: left + 16, rows: 3, allowProposedApi: true });
    outer.write("Project\r\nClaude\r\nCodex");
    pane = new Pane(16, 3, left, frame => {
      frames.push(frame);
      outer.write(frame, painted);
      painted = undefined;
    }, bytes => replies.push(bytes));
  });

  afterEach(() => {
    pane.dispose();
    outer.dispose();
  });

  // Render the actual frame into a second terminal including its sidebar.
  function render(change: string | (() => void)) {
    return new Promise<void>(resolve => {
      painted = resolve;
      if (typeof change === "string") pane.feed(Buffer.from(change));
      else change();
    });
  }

  const row = (y: number) => outer.buffer.active.getLine(y)!.translateToString(true, left).trimEnd();
  const sidebar = () => [0, 1, 2].map(y => outer.buffer.active.getLine(y)!.translateToString(true, 0, left).trimEnd());
  const cell = (x: number) => outer.buffer.active.getLine(0)!.getCell(left + x)!;

  test("clear, alternate buffer, cursor reports and Unicode stay inside the client area", async () => {
    await render(() => {
      const bytes = Buffer.from("e\u0301\uff21!\r\nnormal\x1b[6n");
      pane.feed(bytes.subarray(0, 4));
      pane.feed(bytes.subarray(4));
    });
    expect(replies).toEqual(["\x1b[2;7R"]);
    expect([row(0), row(1)]).toEqual(["e\u0301\uff21!", "normal"]);
    expect(cell(1).getWidth()).toBe(2);
    expect(outer.buffer.active.cursorY).toBe(1);
    expect(outer.buffer.active.cursorX).toBe(left + 6);
    await render("\x1b[?1049h\x1b[2J\x1b[3;1H0123456789abcdef\x1b[?25l");
    expect([row(0), row(2)]).toEqual(["", "0123456789abcdef"]);
    expect(sidebar()).toEqual(["Project", "Claude", "Codex"]);
    expect(outer.buffer.active.type).toBe("normal");
    expect(frames.at(-1)).toEndWith("\x1b[?25l");
    await render("\x1b[?1049l\x1b[?25h");
    expect(row(1)).toBe("normal");
    expect(row(2)).toBe("");
    expect(frames.at(-1)).toEndWith("\x1b[?25h");
  });

  test("dark defaults and ANSI preserve native styles, RGB and 256 colors", async () => {
    await render("A\x1b[31;1;3;4;9mB\x1b[0;38;2;12;34;56;48;5;217mC\x1b[38;5;1mD");
    expect([cell(0).getFgColor(), cell(0).getBgColor()]).toEqual([0xd6d5f1, 0x1f1f22]);
    expect(cell(1).getFgColor()).toBe(0xff888f);
    expect(cell(1).isFgRGB()).toBe(true);
    expect(cell(1).isBold()).toBeTruthy();
    expect(cell(1).isItalic()).toBeTruthy();
    expect(cell(1).isUnderline()).toBeTruthy();
    expect(cell(1).isStrikethrough()).toBeTruthy();
    expect(cell(2).getFgColor()).toBe(0x0c2238);
    expect(cell(2).getBgColor()).toBe(217);
    expect(cell(3).isFgPalette()).toBe(true);
    expect(cell(3).getFgColor()).toBe(1);
  });

  test("all 16 ANSI foregrounds meet 4.5:1 contrast on the dark background", async () => {
    function luminance(rgb: number) {
      const channel = (shift: number) => {
        const x = ((rgb >> shift) & 255) / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
    }
    const codes = [30, 31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96, 97];
    await render(codes.map(code => `\x1b[${code}mX`).join(""));
    for (const x of codes.keys()) {
      const fg = luminance(cell(x).getFgColor()), bg = luminance(cell(x).getBgColor());
      expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
    await render("\r\x1b[30;107mX");
    expect([cell(0).getFgColor(), cell(0).getBgColor()]).toEqual([0x151519, 0xfaf9fc]);
  });

  test("only changed lines repaint, keyboard modes reach the host and mouse tracking remains local", async () => {
    await render("unchanged\r\nfirst");
    await render("\rnext!\x1b[?1;2004;1004;1002;1006h");
    expect(frames.at(-1)).not.toContain("unchanged");
    expect(frames.at(-1)).not.toContain("?1002");
    expect(frames.at(-1)).not.toContain("?1006");
    expect(row(1)).toBe("next!");
    expect(outer.modes).toMatchObject({
      applicationCursorKeysMode: true, bracketedPasteMode: true, sendFocusMode: true, mouseTrackingMode: "none",
    });
    expect(pane.mouseMode).toBe("drag");
    expect(pane.sgrMouse).toBe(true);
    await render("\x1b[?1;2004;1004;1002;1006l");
    expect(pane.mouseMode).toBe("none");
    expect(pane.sgrMouse).toBe(false);
    expect(outer.modes).toMatchObject({ applicationCursorKeysMode: false, bracketedPasteMode: false, sendFocusMode: false });
  });

  test("scrollback, resize and disposal preserve the sidebar and discard late writes", async () => {
    await render("one\r\ntwo\r\nthree\r\nfour");
    expect(row(0)).toBe("two");
    await render(() => pane.scroll(-1));
    expect(row(0)).toBe("one");
    expect(frames.at(-1)).toEndWith("\x1b[?25l");
    await render(() => pane.scroll(1));
    await render(() => pane.scroll(-1));
    await render(() => pane.follow());
    expect(row(0)).toBe("two");
    expect(frames.at(-1)).toEndWith("\x1b[?25h");
    const settled = frames.length;
    pane.follow();
    expect(frames).toHaveLength(settled);
    left = 10;
    outer.resize(left + 20, 4);
    outer.write("\x1b[1;9H  \x1b[2;9H  \x1b[3;9H  ");
    await render(() => pane.resize(20, 4, left));
    await render("\x1b[4;20HX");
    expect(row(3)).toBe("four" + " ".repeat(15) + "X");
    expect(outer.buffer.active.cursorX).toBe(left + 19);
    expect(sidebar()).toEqual(["Project", "Claude", "Codex"]);
    const count = frames.length;
    pane.feed(Buffer.from("late\x1b[6n"));
    pane.dispose();
    await Bun.sleep(10);
    expect(frames).toHaveLength(count);
    expect(replies).toEqual([]);
  });

  test("collapsing the sidebar repaints unchanged lines at the left edge", async () => {
    await render("prompt");
    left = 0;
    await render(() => pane.resize(outer.cols, outer.rows, left));
    expect([row(0), row(1), row(2)]).toEqual(["prompt", "", ""]);
    expect(outer.buffer.active.cursorX).toBe(6);
  });
});
