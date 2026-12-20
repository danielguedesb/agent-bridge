import { Terminal, type IBufferCell } from "@xterm/headless";
import { palette } from "./room-sidebar";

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

function style(cell: IBufferCell) {
  let sgr = csi + "0";
  if (cell.isBold()) sgr += ";1";
  if (cell.isDim()) sgr += ";2";
  if (cell.isItalic()) sgr += ";3";
  if (cell.isUnderline()) sgr += ";4";
  if (cell.isBlink()) sgr += ";5";
  if (cell.isInverse()) sgr += ";7";
  if (cell.isInvisible()) sgr += ";8";
  if (cell.isStrikethrough()) sgr += ";9";
  if (cell.isOverline()) sgr += ";53";
  const fg = color(cell.getFgColor(), cell.getFgColorMode(), palette.ink, cell.isBgDefault() ? onDefault : ansi);
  const bg = color(cell.getBgColor(), cell.getBgColorMode(), palette.bg);
  return sgr + ";38;" + fg + ";48;" + bg + "m";
}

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

  constructor(cols: number, rows: number, private left: number, private write: (frame: string) => void, reply: (bytes: string) => void) {
    const screen = this.screen = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 1000 });
    this.display = trackDisplayModes(screen);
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
    this.lines = [];
    this.paint();
  }

  scroll(lines: number) {
    if (this.disposed) return;
    this.screen.scrollLines(lines);
    this.paint();
  }

  /** Typing returns to the prompt, as in a native terminal. */
  follow() {
    if (this.disposed || this.screen.buffer.active.viewportY === this.screen.buffer.active.baseY) return;
    this.screen.scrollToBottom();
    this.paint();
  }

  dispose() {
    this.disposed = true;
    this.screen.dispose();
  }

  private paint() {
    if (this.disposed) return;
    const { cols, rows, buffer, modes } = this.screen;
    const view = buffer.active;
    const cell = view.getNullCell();
    const normal = style(cell);
    let changes = "";
    for (let y = 0; y < rows; y++) {
      const row = view.getLine(view.viewportY + y);
      let line = "", last = "";
      for (let x = 0; x < cols; x++) {
        if (!row?.getCell(x, cell) || !cell.getWidth()) continue;
        const sgr = cell.isAttributeDefault() ? normal : style(cell);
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
