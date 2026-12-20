import type { Socket } from "node:net";
import type { RoomView } from "./dashboard";
import { Pane } from "./pane";
import { roomSidebar, sidebarWidth } from "./room-sidebar";
import { attach, resize, type Session } from "./sessions";

const { stdout } = process;
export const clear = "\x1b[H\x1b[2J";
export const restore = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?1005l\x1b[?1015l\x1b[?2004l\x1b[?1l\x1b[r\x1b[?25h\x1b[0m";
const click = "\x1b[?1000h\x1b[?1006h";
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
const mouseReport = /\x1b\[<(\d+);(\d+);(\d+)([mM])/g;
const focusReport = /\x1b\[[IO]/g;
const wheelReport = /\x1b\[<6[45];\d+;\d+M$/;
// Ctrl+X starts a native chord in these clients. In agy it cuts the selection.
const chordClients = ["claude", "codex"];
const wheelArrows = /(\x1b\[<64;\d+;\d+M)(?:\x1b[\[O]A)+|(\x1b\[<65;\d+;\d+M)(?:\x1b[\[O]B)+/g;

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
  private session!: Session;

  constructor(private room: RoomView, session: Session, private back: (pending?: Buffer) => void,
              private openCloseMenu: () => void) {
    this.open(session);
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
    const { cols, rows } = this.measure();
    stdout.write(restore + clear);
    // A pane scrolls its own copy of the history. The host's alternate
    // screen keeps none, so a full-screen view asks only for the screen.
    const socket = attach(session, bytes => {
      if (this.socket !== socket) return;
      if (this.pane) this.pane.feed(bytes);
      else stdout.write(bytes);
    }, () => {
      if (this.socket === socket) this.back();
    }, cols, rows, !this.zoom);
    this.socket = socket;
    if (this.zoom) return;
    this.pane = new Pane(cols, rows, this.left, frame => {
      if (this.socket !== socket) return;
      const tracking = this.pane?.mouseMode;
      if (tracking && tracking !== this.tracking) {
        this.tracking = tracking;
        stdout.write("\x1b[?1002l\x1b[?1003l" + click
          + (tracking === "drag" ? "\x1b[?1002h" : tracking === "any" ? "\x1b[?1003h" : ""));
      }
      stdout.write(frame);
    }, reply => { if (!socket.destroyed) socket.write(reply); });
    stdout.write("\x1b[?25l" + click);
    this.refresh(this.room);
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

  private mouse(button: number, x: number, y: number, release: boolean) {
    if (!this.pane) return;
    if (x <= this.left) {
      if (!this.sidebar || release) return;
      if (button === 64 || button === 65) {
        this.refresh(this.room, this.sidebar.offset + (button === 64 ? -3 : 3));
        return;
      }
      if (button !== 0) return;
      if (this.sidebar.backRows.has(y)) {
        this.back();
        return true;
      }
      const id = this.sidebar.clients.get(y);
      if (id) this.switchTo(id);
      return;
    }
    if (this.pane.mouseMode === "none") {
      if (button === 64 || button === 65) this.pane.scroll(button === 64 ? -3 : 3);
      return;
    }
    x -= this.left;
    if (this.pane.sgrMouse) {
      this.socket?.write("\x1b[<" + button + ";" + x + ";" + y + (release ? "m" : "M"));
    } else if (x <= 223 && y <= 223 && !(release && this.pane.mouseMode === "x10")) {
      this.socket?.write(Buffer.from([27, 91, 77, 32 + (release ? 3 : button), x + 32, y + 32]));
    }
  }

  input(bytes: Buffer) {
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

  // IntelliJ's classic terminal follows each wheel report in the alternate
  // screen with arrow keys for the same turn, often in a later read. The
  // report already scrolled, so keep those keys from the client's prompt.
  private withoutWheelArrows(key: string, now: number) {
    const last = now < this.wheelUntil ? this.wheel : "";
    const kept = (last + key).replace(wheelArrows, "$1$2").slice(last.length);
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
    // keystrokes. As below, a report is expected whole within one read.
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
        if (this.mouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4] === "m")) return;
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
