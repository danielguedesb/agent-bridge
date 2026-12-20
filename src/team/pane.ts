import { Terminal, type IBufferCell, type IMarker } from "@xterm/headless";
import { palette } from "./room-sidebar";
import { covers, rowAt, textBetween, wordAt, type Point } from "./selection";

const csi = "\x1b[";

const ansi = [
  "21;21;25", "255;136;143", "117;160;140", palette.amber, palette.blue, palette.violet, "113;204;220", palette.ink,
  palette.muted, "255;164;170", "159;229;188", "255;219;148", "177;202;255", "228;195;255", "153;226;238", "250;249;252",
];
// Lift black text only when the client relies on the default dark background.
const onDefault = [palette.muted, ...ansi.slice(1)];

function color(value: number, mode: number, fallback: string, colors = ansi) {
  // xterm distinguishes ANSI 30–37/90–97 from an explicit 256-color index.
  if (!mode) return "2;" + fallback;
  if (mode === 0x1000000) return "2;" + colors[value];
  if (mode === 0x2000000) return "5;" + value;
  return `2;${value >> 16};${value >> 8 & 255};${value & 255}`;
}

// A selected cell swaps its colors, as a terminal's own selection does.
function style(cell: IBufferCell, selected = false) {
  let sgr = csi + "0";
  if (cell.isBold()) sgr += ";1";
  if (cell.isDim()) sgr += ";2";
  if (cell.isItalic()) sgr += ";3";
  if (cell.isUnderline()) sgr += ";4";
  if (cell.isBlink()) sgr += ";5";
  if (!cell.isInverse() !== !selected) sgr += ";7";
  if (cell.isInvisible()) sgr += ";8";
  if (cell.isStrikethrough()) sgr += ";9";
  if (cell.isOverline()) sgr += ";53";
  const fg = color(cell.getFgColor(), cell.getFgColorMode(), palette.ink, cell.isBgDefault() ? onDefault : ansi);
  const bg = color(cell.getBgColor(), cell.getBgColorMode(), palette.bg);
  return sgr + ";38;" + fg + ";48;" + bg + "m";
}

/** History lines that a terminal owner and a pane keep. A client decides what
 * its history holds, so this only bounds memory, at about 3 KB a line. */
export const scrollback = 100_000;
/** History lines that a pane opens with. It asks for the rest once the
 * operator scrolls to their top, so a switch between agents stays instant. */
export const recent = 1000;
/** An owner ends a snapshot with this private OSC and the number of history
 * lines that it kept back. */
const historyMark = 7377;
export const historyEnd = (older: number) => `\x1b]${historyMark};${older}\x07`;

const before = (a: Point, b: Point) => a.line < b.line || a.line === b.line && a.column < b.column;

// In buffer lines, so that a selection stays on its text while the view
// scrolls. `mark` follows the text of line `at` when the buffer drops lines.
type Picked = { anchor: [Point, Point]; from: Point; to: Point; held: boolean; moved: boolean; mark?: IMarker; at: number };

// Neither the public modes API nor SerializeAddon includes these two flags.
export function trackDisplayModes(screen: Terminal) {
  const state = { cursorVisible: true, sgrMouse: false };
  for (const final of ["h", "l"]) {
    screen.parser.registerCsiHandler({ prefix: "?", final }, params => {
      if (params.includes(25)) state.cursorVisible = final === "h";
      if (params.includes(1006)) state.sgrMouse = final === "h";
      return false;
    });
  }
  screen.parser.registerEscHandler({ final: "c" }, () => {
    state.cursorVisible = true;
    state.sgrMouse = false;
    return false;
  });
  return state;
}

/** Parse native output in a separate terminal so clears, scrolling and
 * alternate buffers stay inside the client area. Only emit changed rows. */
export class Pane {
  private screen: Terminal;
  private lines: string[] = [];
  private lastState = "";
  private lastModes = "";
  private display: ReturnType<typeof trackDisplayModes>;
  private disposed = false;
  private older = 0;
  private loading: boolean;
  private picked?: Picked;

  /** `top` reloads a view with its whole history: the pane paints nothing
   * until that has arrived, then shows it from that line of the owner's on. */
  constructor(cols: number, rows: number, private left: number, private write: (frame: string) => void,
              reply: (bytes: string) => void, private top?: number) {
    const screen = this.screen = new Terminal({ cols, rows, allowProposedApi: true, scrollback });
    this.loading = top !== undefined;
    this.display = trackDisplayModes(screen);
    screen.parser.registerOscHandler(historyMark, older => {
      this.older = Number(older) || 0;
      // The owner counts its lines from further back than this copy does.
      if (this.top !== undefined) screen.scrollToLine(Math.max(0, this.top - this.older));
      this.top = undefined;
      this.loading = false;
      return true;
    });
    // A client that drops its history takes along what the owner kept back
    // and the lines of a selection. Another buffer holds other text.
    const dropped = () => {
      this.older = 0;
      this.pick();
      return false;
    };
    screen.parser.registerCsiHandler({ final: "J" }, params => params[0] === 3 && dropped());
    screen.parser.registerEscHandler({ final: "c" }, dropped);
    screen.buffer.onBufferChange(() => this.pick());
    screen.onData(reply);
    screen.onWriteParsed(() => this.paint());
  }

  get mouseMode() { return this.screen.modes.mouseTrackingMode; }
  get sgrMouse() { return this.display.sgrMouse; }

  feed(bytes: Buffer) {
    if (!this.disposed) this.screen.write(bytes);
  }

  resize(cols: number, rows: number, left: number) {
    if (this.disposed) return;
    this.left = left;
    this.screen.resize(cols, rows);
    // Text flows into other cells at another width.
    this.pick();
    this.lines = [];
    this.paint();
  }

  /** True while the button of a selection is down. */
  get selecting() { return !!this.picked?.held; }

  private pick(picked?: Picked) {
    this.picked?.mark?.dispose();
    this.picked = picked;
  }

  // A full history drops its oldest line for each new one. The selection
  // moves with its text, and goes once the line it began on is dropped.
  private selection() {
    const picked = this.picked;
    const shift = picked?.mark ? picked.mark.line - picked.at : 0;
    if (!picked || !shift) return picked;
    if (picked.mark!.line < 0) return this.pick();
    const move = ({ line, column }: Point) => line + shift < 0 ? { line: 0, column: 0 } : { line: line + shift, column };
    return this.picked = { ...picked, anchor: [move(picked.anchor[0]), move(picked.anchor[1])],
      from: move(picked.from), to: move(picked.to), at: picked.at + shift };
  }

  private point(x: number, y: number): Point {
    const { cols, rows, buffer } = this.screen;
    return {
      line: buffer.active.viewportY + Math.max(0, Math.min(rows - 1, y - 1)),
      column: Math.max(0, Math.min(cols - 1, x - 1)),
    };
  }

  /** The room's mouse reports replace the host terminal's own selection, so
   * the pane stands in for it. A press at a cell of the view starts one: the
   * second press in a row takes the word and the third the line. */
  press(x: number, y: number, presses = 1) {
    if (this.disposed || this.loading) return;
    const point = this.point(x, y);
    const buffer = this.screen.buffer.active;
    const anchor: [Point, Point] = presses === 2 ? wordAt(buffer, point) : presses > 2 ? rowAt(buffer, point) : [point, point];
    const at = anchor[0].line;
    this.pick({ anchor, from: anchor[0], to: anchor[1], held: true, moved: presses > 1,
      mark: this.screen.registerMarker(at - buffer.baseY - buffer.cursorY), at });
    this.paint();
  }

  drag(x: number, y: number) {
    const picked = this.disposed ? undefined : this.selection();
    if (!picked?.held) return;
    const point = this.point(x, y);
    picked.from = before(point, picked.anchor[0]) ? point : picked.anchor[0];
    picked.to = before(picked.anchor[1], point) ? point : picked.anchor[1];
    picked.moved = true;
    this.paint();
  }

  /** The selected text once the button is up. A plain click or a stretch of
   * blank cells selects nothing and removes the selection before it. */
  release() {
    const picked = this.disposed ? undefined : this.selection();
    if (!picked?.held) return "";
    picked.held = false;
    const text = picked.moved ? textBetween(this.screen.buffer.active, picked.from, picked.to) : "";
    if (text.trim()) return text;
    this.pick();
    this.paint();
    return "";
  }

  /** Returns the owner's line at the top of the view once that has reached
   * the top of a history that the owner keeps more of. The caller then
   * reloads the view at that line. */
  scroll(lines: number) {
    if (this.disposed) return 0;
    if (this.loading) {
      if (this.top !== undefined) this.top = Math.max(0, this.top + lines);
      return 0;
    }
    this.screen.scrollLines(lines);
    this.paint();
    const view = this.screen.buffer.active;
    // An alternate buffer has no history and its view is always at the top.
    return lines < 0 && !view.viewportY && view.type === "normal" ? this.older : 0;
  }

  /** Typing returns to the prompt, as in a native terminal. */
  follow() {
    this.top = undefined;
    const view = this.screen.buffer.active;
    if (this.disposed || !this.picked && view.viewportY === view.baseY) return;
    this.pick();
    this.screen.scrollToBottom();
    this.paint();
  }

  dispose() {
    this.disposed = true;
    this.screen.dispose();
  }

  private paint() {
    if (this.disposed || this.loading) return;
    const { cols, rows, buffer, modes } = this.screen;
    const view = buffer.active;
    const cell = view.getNullCell();
    const normal = style(cell);
    const { from, to } = this.selection() ?? {};
    let changes = "";
    for (let y = 0; y < rows; y++) {
      const at = view.viewportY + y;
      const row = view.getLine(at);
      let line = "", last = "";
      for (let x = 0; x < cols; x++) {
        if (!row?.getCell(x, cell) || !cell.getWidth()) continue;
        // Either cell of a wide character selects it.
        const selected = from && to && (covers(from, to, at, x) || cell.getWidth() > 1 && covers(from, to, at, x + 1));
        const sgr = selected ? style(cell, true) : cell.isAttributeDefault() ? normal : style(cell);
        if (sgr !== last) line += sgr;
        last = sgr;
        line += cell.getChars() || " ";
      }
      if (line === this.lines[y]) continue;
      this.lines[y] = line;
      changes += `${csi}${y + 1};${this.left + 1}H${line}`;
    }
    const cursor = this.display.cursorVisible && view.baseY === view.viewportY;
    const position = `${csi}${view.cursorY + 1};${this.left + Math.min(cols, view.cursorX + 1)}H`;
    const tail = position + csi + (cursor ? "?25h" : "?25l");
    const inputModes = csi + (modes.applicationCursorKeysMode ? "?1h" : "?1l")
      + csi + (modes.bracketedPasteMode ? "?2004h" : "?2004l")
      + csi + (modes.sendFocusMode ? "?1004h" : "?1004l");
    const state = tail + modes.mouseTrackingMode + this.sgrMouse;
    const input = inputModes === this.lastModes ? "" : inputModes;
    if (!changes && !input && state === this.lastState) return;
    this.lastState = state;
    this.lastModes = inputModes;
    this.write(csi + "?25l" + csi + "?7l" + changes + csi + "?7h" + csi + "0m" + input + tail);
  }
}
