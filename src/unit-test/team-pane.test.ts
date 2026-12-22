import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { historyEnd, Pane, scrollback } from "../team/pane";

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
    expect([cell(0).getFgColor(), cell(0).getBgColor()]).toEqual([0xdee4f2, 0x141821]);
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

  test("the top of a recent history asks for the rest, and a whole history asks for nothing", async () => {
    const lines = Array.from({ length: 43 }, (_, i) => "line-" + i).join("\r\n");
    // The owner kept 500 older lines back, so line 0 here is its line 500.
    await render(lines + historyEnd(500));
    expect(row(2)).toBe("line-42");
    expect(pane.scroll(-10)).toBe(0);
    expect(pane.scroll(4)).toBe(0);
    expect(pane.scroll(-100)).toBe(500);
    expect(pane.scroll(1)).toBe(0);
    // A later snapshot corrects the count, and the marker itself paints nothing.
    pane.feed(Buffer.from(historyEnd(0)));
    await Bun.sleep(20);
    expect(pane.scroll(-100)).toBe(0);
    expect(frames.join("")).not.toContain("7377");
  });

  test("a client that clears its history or shows another buffer has nothing older to ask for", async () => {
    const lines = Array.from({ length: 43 }, (_, i) => "line-" + i).join("\r\n");
    await render(lines + historyEnd(500));
    // An alternate buffer has no history, and its view is always at its top.
    await render("\x1b[?1049hpager");
    expect(pane.scroll(-3)).toBe(0);
    await render("\x1b[?1049l");
    expect(pane.scroll(-100)).toBe(500);
    pane.follow();
    for (const clear of ["\x1b[3J", "\x1bc"]) {
      await render(clear + "fresh\r\n".repeat(8) + "end-" + clear.length);
      expect(pane.scroll(-100)).toBe(0);
      pane.feed(Buffer.from(historyEnd(500)));
      await Bun.sleep(20);
      expect(pane.scroll(-100)).toBe(500);
      pane.follow();
    }
  });

  test("a pane that reloads its history keeps its picture until all has arrived, then shows the same lines", async () => {
    const lines = Array.from({ length: 103 }, (_, i) => "line-" + i);
    const reload = (top: number) => {
      pane.dispose();
      frames = [];
      pane = new Pane(16, 3, left, frame => {
        frames.push(frame);
        outer.write(frame, painted);
        painted = undefined;
      }, () => {}, top);
    };
    // The view was at the owner's line 60 when it asked for everything.
    reload(60);
    pane.feed(Buffer.from(lines.slice(0, 50).join("\r\n") + "\r\n"));
    await Bun.sleep(20);
    pane.resize(16, 3, left);
    expect(frames).toHaveLength(0);
    // A wheel turn while it loads moves the place to return to.
    expect(pane.scroll(-2)).toBe(0);
    await render(lines.slice(50).join("\r\n") + historyEnd(0));
    expect([row(0), row(1), row(2)]).toEqual(["line-58", "line-59", "line-60"]);
    expect(pane.scroll(-1000)).toBe(0);
    // Lines that arrived since leave the view where it was. A reload that
    // still leaves 20 older lines with the owner counts from where it begins.
    reload(60);
    await render(lines.slice(20).join("\r\n") + "\r\nnew-1\r\nnew-2" + historyEnd(20));
    expect([row(0), row(1), row(2)]).toEqual(["line-60", "line-61", "line-62"]);
    // Turns while it loads never move the place past the first line.
    reload(4);
    expect(pane.scroll(-9)).toBe(0);
    expect(pane.scroll(2)).toBe(0);
    await render(lines.join("\r\n") + historyEnd(0));
    expect([row(0), row(1), row(2)]).toEqual(["line-2", "line-3", "line-4"]);
    // A keystroke while it loads returns to the prompt instead.
    reload(60);
    pane.feed(Buffer.from(lines.slice(0, 50).join("\r\n") + "\r\n"));
    pane.follow();
    expect(pane.scroll(-2)).toBe(0);
    await render(lines.slice(50).join("\r\n") + historyEnd(0));
    expect([row(0), row(1), row(2)]).toEqual(["line-100", "line-101", "line-102"]);
  });

  test("a drag selects text that stays selected while the view scrolls, and typing or a resize drops it", async () => {
    const inverse = (y: number) => {
      const line = outer.buffer.active.getLine(y)!;
      return Array.from({ length: 16 }, (_, x) => line.getCell(left + x)!.isInverse() ? "#" : ".").join("");
    };
    await render("one two\r\nthree \uff21\uff22 four\r\nfive\r\nsix seven\r\neight");
    // The view shows the last three of five lines.
    expect([row(0), row(1), row(2)]).toEqual(["five", "six seven", "eight"]);
    await render(() => pane.press(3, 1));
    expect(pane.selecting).toBe(true);
    await render(() => pane.drag(5, 2));
    expect([inverse(0), inverse(1), inverse(2)]).toEqual(["..##############", "#####...........", "................"]);
    // Dragging back past the start selects the other way.
    await render(() => pane.drag(1, 1));
    expect(inverse(0)).toBe("###.............");
    await render(() => pane.scroll(-2));
    expect([row(0), row(1), row(2)]).toEqual(["one two", "three \uff21\uff22 four", "five"]);
    expect([inverse(0), inverse(1), inverse(2)]).toEqual(["................", "................", "###............."]);
    // A point outside the view counts as its edge, and half of a wide character selects it whole.
    await render(() => pane.drag(8, 0));
    expect([inverse(0), inverse(1)]).toEqual([".......#########", "################"]);
    await render(() => pane.drag(8, 2));
    expect([inverse(0), inverse(1), inverse(2)]).toEqual(["................", "......##########", "###............."]);
    expect(pane.release()).toBe("\uff21\uff22 four\nfiv");
    expect(pane.selecting).toBe(false);
    expect(inverse(1)).toBe("......##########");
    // A drag without a held button and a second release do nothing.
    pane.drag(1, 1);
    expect(pane.release()).toBe("");
    await render(() => pane.follow());
    expect([row(2), inverse(0), inverse(1), inverse(2)]).toEqual(["eight", "................", "................", "................"]);
    await render(() => pane.press(1, 2, 2));
    expect(inverse(1)).toBe("###.............");
    expect(pane.release()).toBe("six");
    await render(() => pane.press(5, 2, 3));
    expect(pane.release()).toBe("six seven");
    await render(() => pane.resize(16, 3, left));
    expect(inverse(1)).toBe("................");
    // A plain click removes the selection before it and copies nothing.
    await render(() => pane.press(1, 1, 2));
    await render(() => pane.press(2, 2));
    expect(inverse(1)).toBe(".#..............");
    await render(() => expect(pane.release()).toBe(""));
    expect([inverse(0), inverse(1)]).toEqual(["................", "................"]);
    // Neither does a stretch of blank cells, by a drag or a double press.
    await render(() => pane.press(12, 1));
    await render(() => pane.drag(15, 1));
    expect(inverse(0)).toBe("...........####.");
    await render(() => expect(pane.release()).toBe(""));
    await render(() => pane.press(14, 3, 2));
    await render(() => expect(pane.release()).toBe(""));
    expect([inverse(0), inverse(2)]).toEqual(["................", "................"]);
    // A space that the client wrote is as blank as a cell it never wrote.
    await render(() => pane.press(4, 2));
    pane.drag(4, 2);
    expect(inverse(1)).toBe("...#............");
    await render(() => expect(pane.release()).toBe(""));
    expect(inverse(1)).toBe("................");
  });

  test("a selected cell swaps its colors, also one that the client had swapped", async () => {
    await render("ab\x1b[7mcd\x1b[0mef");
    const inverse = () => {
      const line = outer.buffer.active.getLine(0)!;
      return Array.from({ length: 6 }, (_, x) => line.getCell(left + x)!.isInverse() ? "#" : ".").join("");
    };
    expect(inverse()).toBe("..##..");
    await render(() => pane.press(2, 1));
    await render(() => pane.drag(5, 1));
    expect(inverse()).toBe(".#..#.");
    expect(pane.release()).toBe("bcde");
  });

  test("a selection goes with the history that the client clears and with the buffer it leaves", async () => {
    const inverse = (y: number) => {
      const line = outer.buffer.active.getLine(y)!;
      return Array.from({ length: 16 }, (_, x) => line.getCell(left + x)!.isInverse() ? "#" : ".").join("");
    };
    const select = async () => {
      await render(() => pane.press(1, 1));
      await render(() => pane.drag(4, 2));
      expect(inverse(0)).toBe("################");
    };
    await render("one\r\ntwo\r\nthree\r\nfour\r\nfive");
    // A pager opens on the alternate buffer, where the same cells hold other text.
    await select();
    expect(pane.release()).toBe("three\nfour");
    await render("\x1b[?1049h\x1b[Hpager text\r\nmore\r\nlast line");
    expect([inverse(0), inverse(1), inverse(2)]).toEqual(["................", "................", "................"]);
    // A selection there has no history to follow and works all the same.
    await render(() => pane.press(1, 3));
    await render(() => pane.drag(4, 3));
    expect(pane.release()).toBe("last");
    expect(inverse(2)).toBe("####............");
    await render("\x1b[?1049l");
    expect([row(0), inverse(0), inverse(1), inverse(2)]).toEqual(["three", "................", "................", "................"]);
    // The button is still down when the client clears its history or resets.
    for (const clear of ["\x1b[3J", "\x1bc"]) {
      await select();
      await render(clear + "x");
      expect(pane.selecting).toBe(false);
      pane.drag(9, 3);
      expect(pane.release()).toBe("");
      expect([inverse(0), inverse(1)]).toEqual(["................", "................"]);
      await render("\x1b[2J\x1b[Hone\r\ntwo\r\nthree\r\nfour\r\nfive");
    }
  });

  test("a selection stays on its text while a full history drops its oldest lines", async () => {
    const lines = Array.from({ length: scrollback + 3 }, (_, i) => "L" + i).join("\r\n");
    await render(lines);
    expect([row(0), row(1), row(2)]).toEqual(["L" + scrollback, "L" + (scrollback + 1), "L" + (scrollback + 2)]);
    pane.scroll(-5);
    await render(() => pane.press(1, 2));
    await render(() => pane.drag(3, 3));
    const selected = "L" + (scrollback - 4) + "\nL" + String(scrollback - 3).slice(0, 2);
    // Four new lines push four old ones out while the button is down.
    await render("\r\nnew-1\r\nnew-2\r\nnew-3\r\nnew-4");
    expect(pane.release()).toBe(selected);
    // The text of a selection that began on a dropped line is gone.
    pane.scroll(-scrollback);
    await render(() => pane.press(1, 1, 3));
    expect(pane.release()).toBe("L4");
    await render("\r\nnew-5");
    await render(() => pane.press(1, 1, 3));
    expect(pane.selecting).toBe(true);
    await render("\r\nnew-6");
    expect(pane.selecting).toBe(false);
    expect(pane.release()).toBe("");
  });

  test("collapsing the sidebar repaints unchanged lines at the left edge", async () => {
    await render("prompt");
    left = 0;
    await render(() => pane.resize(outer.cols, outer.rows, left));
    expect([row(0), row(1), row(2)]).toEqual(["prompt", "", ""]);
    expect(outer.buffer.active.cursorX).toBe(6);
  });
});
