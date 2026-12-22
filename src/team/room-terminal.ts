import type { Socket } from "node:net";
import type { RoomView } from "./dashboard";
import { Pane, recent, scrollback } from "./pane";
import { roomSidebar, sidebarWidth } from "./room-sidebar";
import { copy } from "./selection";
import { attach, resize, type Session } from "./sessions";

const { stdout } = process;
export const clear = "\x1b[H\x1b[2J";
export const restore = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?1005l\x1b[?1015l\x1b[?2004l\x1b[?1l\x1b[r\x1b[?25h\x1b[0m";
// Presses, releases and the motion of a held button, which a selection needs.
const click = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
const mouseReport = /\x1b\[<(\d+);(\d+);(\d+)([mM])/g;
const focusReport = /\x1b\[[IO]/g;
const wheelReport = /\x1b\[<6[45];\d+;\d+M$/;
// Ctrl+X starts a native chord in these clients. In agy it cuts the selection.
const chordClients = ["claude", "codex"];
const wheelArrows = /(\x1b\[<6[45];\d+;\d+M)(?:\x1b[\[O][AB])+/g;
// The start of an escape sequence at the end of a read: a key, a mouse report
// or a paste marker that the next read completes.
const unfinished = /\x1b(?:\[[<?]?[\d;]*|O)?$/;
// Shift, Alt and Ctrl in the button of a mouse report.
const modifiers = 28;

// A viewer is disposable. Each terminal's PTY and scroll state live in its
// owner process and continue running when another client receives input.
export class RoomTerminal {
  private socket?: Socket;
  private pane?: Pane;
  private sidebar?: ReturnType<typeof roomSidebar>;
  private left = 0;
  private tracking = "";
  private zoom = false;
  private pasting = false;
  private pastePrefix = "";
  private chordUntil = 0;
  private wheel = "";
  private wheelUntil = 0;
  private cut?: Buffer;
  private cutTimer?: ReturnType<typeof setTimeout>;
  private pressed = { at: 0, x: 0, y: 0, count: 0 };
  private copy = (text: string) => copy(text, bytes => stdout.write(bytes));
  private session!: Session;

  constructor(private room: RoomView, session: Session, private leave: (pending: Buffer) => void,
              private openCloseMenu: (agent?: string) => void) {
    this.open(session);
  }

  // The dashboard reads on from what is left of a read, and from the start of
  // a sequence that its next read completes.
  private back(pending?: Buffer) {
    this.leave(pending ? Buffer.concat([pending, this.held()]) : this.held());
  }

  private held() {
    clearTimeout(this.cutTimer);
    const cut = this.cut ?? Buffer.alloc(0);
    this.cut = undefined;
    return cut;
  }

  get selected() { return this.session.id; }

  // Restore this exact terminal and zoom level after cancelling the close menu.
  reconnect(sendCtrlQ: boolean) {
    this.open(this.session);
    if (sendCtrlQ) this.socket?.write("\x11");
  }

  private measure() {
    this.left = this.zoom ? 0 : sidebarWidth(stdout.columns);
    return { cols: Math.max(2, stdout.columns - this.left), rows: Math.max(2, stdout.rows) };
  }

  private open(session: Session) {
    this.dispose();
    this.session = session;
    stdout.write(restore + clear);
    this.connect();
    if (this.zoom) return;
    stdout.write("\x1b[?25l" + click);
    this.refresh(this.room);
  }

  // A pane scrolls its own copy of the history and opens with the recent part.
  // `top` replaces a pane that reached the top of that part by one with all
  // of it, at the same line. The host's alternate screen keeps no history,
  // so a full-screen view asks only for the screen.
  private connect(top?: number) {
    const { cols, rows } = this.measure();
    this.socket?.destroy();
    this.pane?.dispose();
    const socket = this.socket = attach(this.session, bytes => {
      if (this.socket !== socket) return;
      if (this.pane) this.pane.feed(bytes);
      else stdout.write(bytes);
    }, () => {
      if (this.socket === socket) this.back();
    }, cols, rows, this.zoom ? 0 : top === undefined ? recent : scrollback);
    this.pane = this.zoom ? undefined : new Pane(cols, rows, this.left, frame => {
      if (this.socket !== socket) return;
      const tracking = this.pane?.mouseMode;
      if (tracking && tracking !== this.tracking) {
        this.tracking = tracking;
        stdout.write("\x1b[?1003l" + click + (tracking === "any" ? "\x1b[?1003h" : ""));
      }
      stdout.write(frame);
    }, reply => { if (!socket.destroyed) socket.write(reply); }, top);
  }

  // Preserve a manually scrolled roster across status updates. Opening a
  // different client or resizing clears the sidebar and reveals the selection.
  refresh(room: RoomView, offset = this.sidebar?.offset) {
    this.room = room;
    if (!this.pane) return;
    const next = roomSidebar(room, this.selected, stdout.columns, stdout.rows, offset);
    if (next.frame !== this.sidebar?.frame) {
      // Preserve the prompt cursor while unread counts change.
      stdout.write("\x1b7" + next.frame + "\x1b8");
    }
    this.sidebar = next;
  }

  resize() {
    this.sidebar = undefined;
    const { cols, rows } = this.measure();
    this.pane?.resize(cols, rows, this.left);
    resize(this.session, cols, rows);
    this.refresh(this.room);
  }

  private switchTo(id: string) {
    if (id === this.selected) return;
    const next = this.room.sessions.find(s => s.id === id && s.mode === "terminal");
    if (next) this.open(next);
  }

  private cycle(steps: number) {
    const ids = new Set(this.room.sessions.filter(s => s.mode === "terminal").map(s => s.id));
    const order = this.room.units.filter(u => ids.has(u.id));
    if (order.length < 2) return false;
    const index = order.findIndex(u => u.id === this.selected);
    this.switchTo(order[(index + steps % order.length + order.length) % order.length].id);
    return true;
  }

  private report(button: number, x: number, y: number, release: boolean) {
    if (this.pane?.sgrMouse) {
      this.socket?.write("\x1b[<" + button + ";" + x + ";" + y + (release ? "m" : "M"));
    } else if (x <= 223 && y <= 223 && !(release && this.pane?.mouseMode === "x10")) {
      this.socket?.write(Buffer.from([27, 91, 77, 32 + (release ? 3 : button), x + 32, y + 32]));
    }
  }

  private mouse(button: number, x: number, y: number, release: boolean, now: number) {
    if (!this.pane) return;
    const wheel = button === 64 || button === 65;
    if (wheel && release) return;
    // A selection that began in the pane ends wherever the button comes up.
    // A press starts none over the sidebar, even if a release went missing.
    if (!wheel && (this.pane.selecting && (release || button & 32) || x > this.left && this.pane.mouseMode === "none")) {
      this.select(button, x - this.left, y, release, now);
      return;
    }
    if (x <= this.left) {
      if (!this.sidebar || release) return;
      if (wheel) {
        this.refresh(this.room, this.sidebar.offset + (button === 64 ? -3 : 3));
        return;
      }
      if (button !== 0) return;
      if (this.sidebar.backRows.has(y)) {
        this.back();
        return true;
      }
      const id = this.sidebar.clients.get(y);
      // The × is the last column before the gutter. Accept a near miss there.
      if (this.sidebar.stops.has(y) && x >= this.left - 2) {
        this.openCloseMenu(id);
        return true;
      }
      if (id) this.switchTo(id);
      return;
    }
    if (this.pane.mouseMode === "none") {
      // At the top of its recent history the pane names the line to reload
      // at. A reload would drop a selection that is still being made.
      const top = this.pane.scroll(button === 64 ? -3 : 3);
      if (top && !this.pane.selecting) this.connect(top);
      return;
    }
    // The host reports the motion of a held button for the room's sake.
    const moving = button & 32 && this.pane.mouseMode !== "drag" && this.pane.mouseMode !== "any";
    if (!moving) this.report(button, x - this.left, y, release);
  }

  // A client that does not track the mouse leaves it to the terminal, where a
  // drag selects text. The pane does that here, and copies on release because
  // the host terminal's own copy shortcut knows nothing of this selection.
  private select(button: number, x: number, y: number, release: boolean, now: number) {
    if (!this.pane) return;
    // A modifier that goes down during a drag must not strand the selection.
    const plain = button & ~modifiers;
    if (plain === 32) {
      // A drag is no part of a double press.
      this.pressed.count = 0;
      this.pane.drag(x, y);
    } else if (plain === 0 && release) {
      const text = this.pane.release();
      if (text) this.copy(text);
    } else if (button === 0) {
      const last = this.pressed;
      const count = now - last.at < 400 && last.x === x && last.y === y ? last.count % 3 + 1 : 1;
      this.pressed = { at: now, x, y, count };
      this.pane.press(x, y, count);
    }
  }

  // The kernel hands over a burst of input in pieces, which can end inside an
  // escape sequence. Its start waits for the rest, so that neither half
  // reaches the client as text. An Escape key arrives alone and never waits.
  // What waits outlives a switch to another view, where the rest arrives.
  input(bytes: Buffer) {
    if (this.cut) bytes = Buffer.concat([this.held(), bytes]);
    const start = bytes.length > 1 ? bytes.subarray(-24).toString("latin1").match(unfinished)?.[0].length : 0;
    if (start) {
      this.cut = Buffer.from(bytes.subarray(-start));
      this.cutTimer = setTimeout(() => this.typed(this.held()), 20);
      bytes = bytes.subarray(0, -start);
    }
    if (bytes.length) this.typed(bytes);
  }

  private typed(bytes: Buffer) {
    // A delimiter can cross reads. Its prefix was already forwarded, so
    // keep it for recognition only and never delay a standalone Escape.
    const prior = this.pastePrefix.length;
    const text = this.pastePrefix + bytes.toString("latin1");
    let offset = 0;
    let from = 0;
    while (true) {
      const marker = this.pasting ? pasteEnd : pasteStart;
      const index = text.indexOf(marker, offset);
      if (index < 0) break;
      offset = index + marker.length;
      const start = this.pasting ? from : Math.max(0, index - prior);
      if (start > from) this.keys(bytes.subarray(from, start));
      this.chordUntil = 0;
      this.wheel = "";
      this.socket?.write(bytes.subarray(start, offset - prior));
      this.pasting = !this.pasting;
      from = offset - prior;
    }
    const suffix = text.slice(Math.max(offset, text.lastIndexOf("\x1b")));
    this.pastePrefix = (this.pasting ? pasteEnd : pasteStart).startsWith(suffix) ? suffix : "";
    if (from === bytes.length) return;
    if (this.pasting) this.socket?.write(bytes.subarray(from));
    else this.keys(bytes.subarray(from));
  }

  // Some terminals also send arrow keys for a wheel turn on the alternate
  // screen, often in a later read and not always in the turn's direction. No
  // hand presses a key that soon after a turn, so keep them from the client's
  // prompt: the report already scrolled.
  private withoutWheelArrows(key: string, now: number) {
    const last = now < this.wheelUntil ? this.wheel : "";
    const kept = (last + key).replace(wheelArrows, "$1").slice(last.length);
    // Only a report starts the wait. Its arrows follow within milliseconds,
    // and a key that the operator holds must get through once it has passed.
    const report = kept.match(wheelReport)?.[0];
    if (report) this.wheelUntil = now + 50;
    if (report || kept) this.wheel = report ?? "";
    return kept;
  }

  private keys(bytes: Buffer) {
    const now = performance.now();
    const key = this.withoutWheelArrows(bytes.toString("latin1"), now);
    if (key.length < bytes.length) bytes = Buffer.from(key, "latin1");
    if (!key) return;
    // A lone Ctrl+X starts a native chord such as Claude Code's Ctrl+X Ctrl+S,
    // and Claude Code waits three seconds for the second key. The read with
    // that key belongs to the client. Mouse and focus reports aren't
    // keystrokes.
    const typed = key.replace(mouseReport, "").replace(focusReport, "");
    const chord = typed !== "" && now < this.chordUntil;
    if (typed) {
      const client = this.room.units.find(unit => unit.id === this.selected)?.client ?? "";
      this.chordUntil = !chord && typed === "\x18" && chordClients.includes(client) ? now + 3000 : 0;
    }
    if (key === "\x11\x11") return this.socket?.write("\x11");
    if (key === "\x11") return this.openCloseMenu();
    if (key === "\x07\x07") return this.socket?.write("\x07");
    // The first dashboard keystroke can arrive in the same read as Ctrl+G.
    if (bytes[0] === 7 && bytes[1] !== 7) return this.back(bytes.subarray(1));
    if (key === "\x1b[18~") {
      this.zoom = !this.zoom;
      return this.open(this.session);
    }
    if (this.pane) {
      // Ctrl+S or Ctrl+] advances, Ctrl+A goes back. Fold key repeat into
      // one switch. Never redirect a buffer containing ordinary client input.
      if (!chord && /^[\x13\x1d\x01]+$/.test(key)) {
        let steps = 0;
        for (const byte of bytes) steps += byte === 1 ? -1 : 1;
        if (this.cycle(steps)) return;
      }
      // A press, release and further keyboard bytes can share one read.
      let offset = 0;
      for (const match of key.matchAll(mouseReport)) {
        if (match.index > offset) this.send(bytes.subarray(offset, match.index));
        // A back press ends this view. Consume its release in the same read.
        if (this.mouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4] === "m", now)) return;
        offset = match.index + match[0].length;
      }
      if (offset) bytes = bytes.subarray(offset);
    }
    if (bytes.length) this.send(bytes);
  }

  // Typing returns a scrolled pane to the prompt, as in a native terminal.
  private send(bytes: Buffer) {
    if (bytes.toString("latin1").replace(focusReport, "")) this.pane?.follow();
    this.socket?.write(bytes);
  }

  dispose() {
    this.socket?.destroy();
    this.socket = undefined;
    this.pane?.dispose();
    this.pane = undefined;
    this.sidebar = undefined;
    this.tracking = "";
    this.pasting = false;
    this.pastePrefix = "";
    this.chordUntil = 0;
    this.wheel = "";
  }
}
