import { clean, palette, roomTitle } from "./room-sidebar";
import { RoomTerminal, clear, restore } from "./room-terminal";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { labelSeat, savedTeam, withLineupLock } from "./lineup";
import { lineup, startClients } from "../cli/start";
import { closeRooms, stopRoom } from "./room-actions";
import { sessions, stopSessions, type Session } from "./sessions";
import { TeamStore, type Unit } from "./store";
import { checkRegistration, checkoutRoot, currentBranch, listWorkspaces, openWorkspace, overlaps, planWorkspace,
  refreshWorkspace, renameRoom, reopenWorkspace, type Workspace } from "./workspace";

const esc = "\x1b[";
const reset = esc + "0m";
const enter = restore + esc + "?1049h" + esc + "?25l" + esc + "?1000h" + esc + "?1006h" + clear;
const exit = restore + esc + "?1049l";
type State = ReturnType<TeamStore["status"]>;
export type RoomView = Workspace & Pick<State, "goal" | "driver" | "units"> & {
  sessions: Session[];
  labels?: Map<string, string>;
};
interface View {
  rooms: RoomView[];
  room: number;
  unit: number;
  note: string;
  warnings: string[];
  prompt?: { label: string; value: string };
  help?: boolean;
  hasClosedRooms?: boolean;
  confirmation?: { stopping?: boolean } & (
    | { action: "exit"; room?: RoomView; terminal?: RoomTerminal }
    | { action: "close" | "project" | "forget"; room: RoomView; rooms: RoomView[] }
  );
}
type CloseTarget = { close: "close" | "project"; index: number };
export type DashboardTarget = { x: number; y: number; width: number } &
  ({ room: number } | { unit: number } | { key: string } | CloseTarget);

const shortcuts = [
  ["← →", "Switch rooms", "Ctrl+S", "Next agent"],
  ["↑ ↓", "Select an agent", "Ctrl+A", "Previous agent"],
  ["Enter", "Open agent or reopen room", "Click name", "Switch agents"],
  ["N", "Create a room", "F7", "Toggle full screen"],
  ["R", "Rename the selected room", "Ctrl+G", "Return to rooms"],
  ["C", "Close room", "Ctrl+G twice", "Send Ctrl+G to agent"],
  ["Shift+C", "Close project", "← Project", "Return to rooms"],
  ["Delete", "Forget room permanently", "Scroll sidebar", "Browse agents"],
  ["+", "Add an agent", "Ctrl+Q", "Stop room and exit"],
  ["G", "Set the objective", "Ctrl+Q twice", "Send Ctrl+Q to agent"],
  ["D", "Choose the driver", "", ""],
  ["L", "Label the selected agent", "", ""],
  ["Ctrl+Q", "Stop room and exit", "", ""],
  ["X", "Stop the selected agent", "", ""],
  ["Q", "Detach and keep agents running", "", ""],
  ["Click", "Select a room or agent", "", ""],
];

function helpScreen(width: number, height: number) {
  const { cell, accent, ink, pane } = palette;
  const lines: string[] = [];
  if (height >= shortcuts.length + 3) lines.push(cell("", width, ink, pane));
  if (width >= 85 && height >= shortcuts.length + 2) {
    const half = Math.floor(width / 2);
    lines.push(cell("   Dashboard", half, ink, pane, true) + cell("   Inside a room", width - half, ink, pane, true));
    if (height >= shortcuts.length + 4) lines.push(cell("", width, ink, pane));
    lines.push(cell("", width));
    for (const [key, action, native, description] of shortcuts) {
      lines.push(cell("   " + key, 12, accent) + cell(action, half - 12)
        + cell("   " + native, 19, accent) + cell(description, width - half - 19));
    }
  } else {
    for (const line of ["  Dashboard", "  ← → Rooms   ↑ ↓ Agents   Enter Open/reopen", "  N New room   R Rename room   G Goal",
      "  C Close room   Shift+C Close project", "  Delete Forget room permanently",
      "  + Add agent   L Label agent   X Stop agent", "  D Driver   Q Detach   Ctrl+Q Stop and exit",
      "  Inside a room", "  Ctrl+S Next   Ctrl+A Previous",
      "  Ctrl+G Rooms   Ctrl+Q Stop and exit",
      "  F7 Full screen   Double Ctrl+G/Q to send"]) {
      lines.push(cell(line, width, line === "  Dashboard" || line === "  Inside a room" ? accent : ink));
    }
  }
  let frame = "";
  for (let i = 0; i < height; i++) frame += esc + (i + 1) + ";1H" + (lines[i] ?? cell("", width));
  return frame;
}

function footerActions(view: View, width: number, y: number, targets: DashboardTarget[]) {
  const { cell, accent, ink, pane } = palette;
  const wide = width >= 85;
  const actions: [string, string, string?][] = [];
  if (view.confirmation) {
    if (!view.confirmation.stopping) {
      actions.push(["Enter Confirm", "\r"], ["Esc Cancel", "\x1b"]);
      if (view.confirmation.action === "exit" && view.confirmation.terminal && width >= 55) actions.push(["Ctrl+Q Send to agent", "\x11"]);
    }
  } else if (view.help) {
    actions.push(["? / Esc Close shortcuts", "?"]);
  } else if (view.prompt) {
    actions.push(["Enter Confirm", "\r"], ["Esc Cancel", "\x1b"]);
  } else {
    if (view.rooms.length) actions.push([wide ? "← → Rooms" : "←→ Rooms", "\x1b[C", "\x1b[D"]);
    actions.push([wide ? "N New room" : "N New", "n"]);
    if (view.rooms.length) {
      const selected = view.rooms[view.room];
      actions.push(["R Rename room", "r"]);
      if (selected.units.length) {
        actions.push([wide ? "↑ ↓ Agents" : "↑↓ Agents", "\x1b[B", "\x1b[A"], ["Enter Open", "\r"]);
      } else actions.push(["Enter Reopen", "\r"]);
      if (width >= 56) actions.push([width >= 95 ? "+ Add agent" : "+ Add", "+"]);
      if (selected.sessions.some(s => s.id === selected.units[view.unit]?.id)) actions.push(["L Label agent", "l"]);
      if (width >= 105) actions.push(["G Goal", "g"]);
    }
    actions.push([width >= 50 ? "? Help" : "?", "?"]);
    if (width >= 70) actions.push(["Q Detach", "q"]);
    if (view.rooms[view.room]?.sessions.length) actions.push(["Ctrl+Q Stop room", "\x11"]);
  }
  let x = wide ? 4 : 3;
  // Keep the action's target explicit. Hide secondary shortcuts before
  // shortening “Rename room” or “Label agent” into ambiguous verbs.
  const required = (gap: number) => actions.reduce((sum, [text]) => sum + Bun.stringWidth(text) + gap, x - 1 - gap);
  for (const key of ["\x11", "g", "l", "r", "q", "+"]) {
    if (required(2) <= width) break;
    const index = actions.findIndex(action => action[1] === key);
    if (index >= 0) actions.splice(index, 1);
  }
  const gap = wide && required(3) <= width ? 3 : 2;
  let output = cell("", x - 1, ink, pane);
  for (const [label, key, previous] of actions) {
    const size = Bun.stringWidth(label);
    if (previous) targets.push({ x, y, width: 1, key: previous });
    targets.push({ x, y, width: size, key });
    const keySize = previous ? (wide ? 3 : 2) : label.split(" ")[0].length;
    output += cell(label.slice(0, keySize), keySize, accent, pane)
      + cell(label.slice(keySize), size - keySize, ink, pane);
    x += size;
    const spacing = Math.min(gap, width - x + 1);
    output += cell("", spacing, ink, pane);
    x += spacing;
  }
  return output + cell("", width - x + 1, ink, pane);
}

export function renderDashboard(view: View, width: number, height: number, targets: DashboardTarget[] = []) {
  targets.length = 0;
  const { cell, ink, muted, accent, bg, amber, pane, focus, rule } = palette;
  if (view.confirmation && (width < 45 || height < 12)) {
    return clear + (view.confirmation.stopping ? "Stopping…" : "Enlarge window to confirm. Esc to cancel.");
  }
  if (width < 45 || height < 12) return clear + "Enlarge window to 45 × 12. Q to detach.";
  // Keep the action row at the same height across the dashboard, prompts and help.
  const padded = height >= 18;
  const barHeight = padded ? 3 : 1;
  const actionY = height - (padded ? 1 : 0);
  const row = (y: number, value: string) => esc + y + ";1H" + value;
  const band = (y: number, value: string, above: string, below: string) => padded
    ? row(y - 1, above) + row(y, value) + row(y + 1, below)
    : row(y, value);
  // Half blocks give the action bar half a text row of padding on each side.
  const actions = band(actionY, footerActions(view, width, actionY, targets),
    cell("▄".repeat(width), width, pane, bg), cell("▀".repeat(width), width, pane, bg)) + reset;
  if (view.confirmation) {
    const request = view.confirmation;
    const { room, stopping } = request;
    const count = request.action === "exit" ? room?.sessions.length ?? 0
      : request.rooms.reduce((n, r) => n + r.sessions.length, 0);
    const agents = count === 1 ? "1 managed agent" : count + " managed agents";
    const top = Math.floor((height - barHeight - 5) / 2);
    const line = (y: number, text: string, color = muted) => row(y, cell("   " + text, width, color));
    if (request.action !== "exit") {
      const project = request.action === "project";
      const forget = request.action === "forget";
      const size = request.rooms.length;
      const title = project ? "Close project" : forget ? "Forget room" : "Close room";
      const detail = project ? size + (size === 1 ? " room" : " rooms") + " · " + agents : agents;
      return clear + row(top, cell("", 3) + (project
        ? cell(basename(request.room.project), width - 6, ink, bg, true)
        : roomTitle(request.room, width - 6)))
        + line(top + 1, request.room.project)
        + line(top + 3, stopping ? "Stopping " + agents + "…" : title + "?", accent)
        + line(top + 4, detail + (count ? " will stop." : "."))
        + (forget
          ? line(top + 5, "Permanently erase room data and links.", amber)
            + line(top + 6, "Project files and native chats stay.")
          : line(top + 5, "Saved data stays. Reopen in this project")
            + line(top + 6, "with abg start --room " + (project ? "NAME" : request.room.name)))
        + actions;
    }
    const question = stopping ? "Stopping " + agents + "…" : count ? "Stop " + agents + " and exit?" : "Exit the dashboard?";
    return clear + (room ? row(top, cell("", 3) + roomTitle(room, width - 6)) : "")
      + line(top + 2, question, accent)
      + line(top + 3, count ? "Other rooms and external agents stay open." : "No managed agents will stop.")
      + (count ? line(top + 4, "Saved chats can reopen with abg start.") : "") + actions;
  }
  if (view.help) return helpScreen(width, height - barHeight) + actions;
  const selected = view.rooms[view.room];
  const unit = selected?.units[view.unit];
  const wide = width >= 85;
  const sidebar = wide ? Math.min(28, Math.floor(width * 0.21)) : 0;
  const pad = wide ? 3 : 2;
  const content = width - sidebar - pad * 2;
  const note = view.note || (process.env.AGENTBRIDGE_SAFE === "0"
    ? "AGENTBRIDGE_SAFE=0 · new supported agents request full permissions" : "");
  const rows = height - barHeight - (view.prompt || note ? barHeight : 0);
  const spacious = height >= 24;
  const names: string[] = [];
  const roomRows = new Map<number, number>();
  const closeRows = new Map<number, CloseTarget>();
  let active = 0;
  let previous = "";
  for (const [index, room] of view.rooms.entries()) {
    if (room.project !== previous) {
      if (previous || spacious) names.push(cell("", sidebar, muted, pane));
      closeRows.set(names.length, { close: "project", index });
      names.push(cell("   " + basename(room.project), sidebar - 3, muted, pane, true)
        + cell(" × ", 3, muted, pane));
      previous = room.project;
    }
    const current = selected === room;
    if (current) active = names.length;
    roomRows.set(names.length, index);
    const unread = room.units.reduce((n, member) => n + member.unread, 0);
    const label = unread ? "•" + unread : String(room.units.length);
    const color = current ? focus : pane;
    if (current) closeRows.set(names.length, { close: "close", index });
    names.push(cell((current ? "  › " : "    ") + room.name, sidebar - label.length - 4, ink, color, current)
      + cell(" " + label, label.length + 1, unread ? amber : muted, color)
      + cell(current ? " × " : "", 3, ink, color));
  }
  const lines: string[] = [];
  const line = (s = "", color = ink, bold = false) => lines.push(cell(s, content, color, bg, bold));
  function paragraph(text: string, limit: number, color = ink) {
    const parts = Bun.wrapAnsi(clean(text), content, { hard: true }).split("\n");
    for (const [i, part] of parts.slice(0, limit).entries()) {
      line(i === limit - 1 && parts.length > limit ? part + "…" : part, color);
    }
  }
  if (spacious) line();
  if (selected) {
    const count = selected.units.length + " online";
    lines.push(roomTitle(selected, content - count.length - 1) + cell(" " + count, count.length + 1, muted));
    const branch = selected.branch ? "Branch  " + selected.branch : "No branch";
    const base = selected.base ? "  ←  " + selected.base + " · " + selected.commit?.slice(0, 8) : "";
    line(branch + base, muted);
    if (spacious) { line(); line("Objective", accent, true); }
    if (selected.goal) paragraph(selected.goal, spacious ? 3 : 1);
    else line("Press G to set an objective, or give one to an agent.", muted);
    if (rows > 10) line();
    const idWidth = selected.labels?.size
      ? Math.min(32, Math.floor(content * 0.37)) : Math.min(20, Math.floor(content * 0.28));
    const roleWidth = Math.min(15, Math.max(10, Math.floor(content * 0.18)));
    const statusWidth = content - idWidth - roleWidth - 7;
    const columns = (name: string, role: string, status: string, unread: string, chosen: boolean, title = false) => {
      const base = chosen ? focus : bg;
      const color = title ? muted : ink;
      lines.push(cell(name, idWidth, color, base, chosen)
        + cell(role, roleWidth, title ? muted : ink, base)
        + cell(status, statusWidth, title ? muted : ink, base)
        + cell(unread, 7, title || !unread ? muted : amber, base));
    };
    columns("  Agent", "Role", "Activity", "Inbox", false, true);
    if (spacious) line("─".repeat(content), rule);
    // Keep four agents visible where possible before expanding the details below.
    const remaining = rows - lines.length;
    const details = spacious ? Math.min(8, Math.max(5, remaining - 4)) : rows > 10 ? 5 : 2;
    const maxUnits = Math.max(1, remaining - details);
    const offset = Math.max(0, view.unit - maxUnits + 1);
    for (const [index, item] of selected.units.slice(offset, offset + maxUnits).entries()) {
      const session = selected.sessions.find(s => s.id === item.id);
      const role = item.id === selected.driver ? "Driver" : { unassigned: "Available", worker: "Worker", reviewer: "Reviewer" }[item.role];
      const history = session?.recovery === "resume" ? "Saved chat" : session?.recovery === "fresh" ? "Fresh chat" : "";
      const idle = session?.mode === "background" ? (history ? history + " · on demand" : "On demand")
        : history || (session ? "Terminal" : "External");
      const activity = item.status || item.task || idle;
      if (!view.prompt) targets.push({ x: sidebar + pad + 1, y: lines.length + 1, width: content, unit: offset + index });
      const label = selected.labels?.get(item.id);
      const name = label ? label + " · " + item.id : item.id;
      columns((item === unit ? "› " : "  ") + name, role, activity, item.unread ? "•" + item.unread : "", item === unit);
    }
    if (!selected.units.length) line("Room stopped. Press Enter to reopen or + to add an agent.", muted);
    if (rows > 10) line();
    if (unit?.unread) {
      line("Check inbox · " + unit.unread + " unread   team_inbox or abg team inbox", amber);
      if (spacious) line();
    }
    const shared = view.rooms.filter(r => r !== selected && r.units.length && checkoutRoot(r) === checkoutRoot(selected));
    if (shared.length) line("Shared checkout · " + shared.map(r => r.name).join(", "), amber);
    for (const warning of view.warnings.slice(0, 2)) line("! " + warning, amber);
    if (unit) {
      const label = selected.labels?.get(unit.id);
      if (label && Bun.stringWidth(label + " · " + unit.id) > idWidth - 2) line("Agent ID  " + unit.id, muted);
      if (unit.task) {
        if (spacious) line("Assignment for " + unit.id, accent, true);
        paragraph(unit.task, Math.max(1, rows - lines.length - 5));
      } else if (unit.status && Bun.stringWidth(unit.status) >= statusWidth) {
        if (spacious) line("Update from " + unit.id, accent, true);
        paragraph(unit.status, 4);
      }
      if (unit.files.length) line("Scope  " + unit.files.join("  ·  "), muted);
      if (unit.capabilities.length) line("Skills  " + unit.capabilities.join("  ·  "), muted);
      if (unit.client !== "codex" && unit.client !== "claude") line("Shell tools · abg team   /   abg team inbox", muted);
    }
    if (spacious) {
      while (lines.length < rows - 3) line();
      line(selected.base ? "Worktree" : "Working directory", muted, true);
    }
    line(selected.cwd, muted);
  } else {
    line(view.hasClosedRooms ? "No open rooms." : "No local rooms yet.", accent, true);
    if (view.hasClosedRooms) {
      line("List saved rooms with abg pairs.", muted);
      line("Reopen with abg start --room NAME.", muted);
    }
    line("Press N to create a room here.", muted);
    line(process.cwd());
  }
  const start = spacious ? 2 : 1;
  const first = Math.max(0, active - rows + start + 1);
  let output = "";
  for (let i = 0; i < rows; i++) {
    output += esc + (i + 1) + ";1H";
    if (sidebar) {
      const sideRow = first + i - start;
      const room = roomRows.get(sideRow);
      const close = closeRows.get(sideRow);
      if (!view.prompt && i >= start) {
        if (close) targets.push({ x: sidebar - 2, y: i + 1, width: 3, ...close });
        if (room !== undefined) targets.push({ x: 1, y: i + 1, width: close ? sidebar - 3 : sidebar, room });
      }
      const side = i === start - 1 ? cell("   ◆  AgentBridge", sidebar, accent, pane, true)
        : i >= start ? names[first + i - start] : undefined;
      output += side ?? cell("", sidebar, muted, pane);
    }
    output += cell("", pad) + (lines[i] ?? cell("", content)) + cell("", pad);
  }
  if (view.prompt || note) {
    const blank = cell("", width);
    const indent = " ".repeat(pad);
    let text: string;
    if (view.prompt) {
      const label = indent + view.prompt.label + " › ";
      const labelWidth = Math.min(Bun.stringWidth(clean(label)), width - 2);
      const valueWidth = Math.min(Bun.stringWidth(clean(view.prompt.value)), width - labelWidth - 1);
      text = cell(label, labelWidth, accent, bg, true)
        + cell(view.prompt.value, valueWidth, palette.white)
        + cell("▌", width - labelWidth - valueWidth, accent);
    } else text = cell(indent + note, width, amber);
    output += band(actionY - barHeight, text, blank, blank);
  }
  return output + actions;
}

function readRoom(room: Workspace): RoomView {
  const store = TeamStore.existing(room.dir);
  try {
    const current: RoomView = { ...room, goal: null, units: [], driver: null, ...store?.status(), sessions: sessions(room.dir) };
    if (current.sessions.length) {
      // Keep other rooms accessible if a saved lineup needs repair.
      try {
        const managed = new Set(current.sessions.map(s => s.id));
        // A later join can introduce an ID matching an older label. IDs win.
        const ids = new Set(current.units.map(u => u.id.toLowerCase()));
        current.labels = new Map();
        for (const { id, label } of savedTeam(room)) {
          if (label && managed.has(id) && !ids.has(label.toLowerCase())) current.labels.set(id, label);
        }
      } catch { /* Label edits and launches report lineup errors. */ }
    }
    return current;
  } finally { store?.close(); }
}

export async function dashboard(root: string, initial: string, instructions = true) {
  const { stdin, stdout } = process;
  const view: View = { rooms: [], room: 0, unit: 0, note: "", warnings: [] };
  const targets: DashboardTarget[] = [];
  let target = initial;
  let shell: RoomTerminal | undefined;
  let input: { label: string; value: string; submit: (value: string) => Promise<void>; allowEmpty?: boolean } | undefined;
  let busy = false;
  let lastCheck = 0;
  let done = false;
  let last = "";
  const write = (value: string | Buffer) => stdout.write(value);
  const render = () => {
    if (shell || done) return;
    view.prompt = input;
    const frame = renderDashboard(view, stdout.columns, stdout.rows, targets);
    if (frame !== last) { write(frame); last = frame; }
  };
  function refresh() {
    // A timer can see a half-started team while input is still disabled.
    // The operation refreshes the dashboard once it has settled.
    if (done || busy) return;
    if (view.confirmation) return render();
    try {
      if (shell) {
        const saved = refreshWorkspace(root, view.rooms[view.room]);
        if (!saved || saved.closed) return back();
        const current = readRoom(saved);
        view.rooms[view.room] = current;
        view.unit = Math.max(0, current.units.findIndex(u => u.id === shell?.selected));
        shell.refresh(current);
        return;
      }
      const previous = view.rooms[view.room];
      let selectedId: string | undefined = previous?.units[view.unit]?.id;
      const workspaces = listWorkspaces(root);
      view.hasClosedRooms = workspaces.some(room => room.closed);
      view.rooms = workspaces.filter(room => !room.closed)
        .sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name)).map(readRoom);
      const index = view.rooms.findIndex(room => room.dir === target);
      if (index < 0) {
        view.room = Math.max(0, Math.min(view.room, view.rooms.length - 1));
        target = view.rooms[view.room]?.dir ?? "";
        selectedId = undefined;
        view.warnings = [];
        lastCheck = 0;
      } else view.room = index;
      const room = view.rooms[view.room];
      if (input && previous && (previous.dir !== room?.dir || previous.registeredAt !== room.registeredAt || previous.name !== room.name)) {
        input = undefined;
        view.note = "The room changed. Prompt cancelled.";
      }
      if (room && room.base === null) room.branch = currentBranch(room.cwd);
      view.unit = Math.max(0, room?.units.findIndex(u => u.id === (selectedId ?? room.driver)) ?? 0);
      if (room && Date.now() - lastCheck > 5000) {
        lastCheck = Date.now();
        view.warnings = overlaps(room, view.rooms).flatMap(peer => [
          `Overlap · ${peer.room} · ${peer.files.join(", ")}`,
          ...(peer.details ?? []).map(owner => `${owner.id} · ${owner.task}`),
        ]);
      }
    } catch (error) { view.note = String(error); }
    render();
  }
  function back(pending?: Buffer) {
    if (shell) {
      view.unit = Math.max(0, view.rooms[view.room].units.findIndex(u => u.id === shell?.selected));
      shell.dispose();
      shell = undefined;
    }
    last = "";
    write(enter);
    refresh();
    if (pending?.length) stdin.unshift(pending);
  }
  function open(room: RoomView, unit: Unit, sendEscape = false) {
    const session = room.sessions.find(s => s.id === unit.id);
    if (!session || session.mode === "background") {
      view.note = session ? "Background agent. Send a task from the driver." : "This agent has its own terminal.";
      return;
    }
    shell = new RoomTerminal(room, session, back, confirmExit);
    if (sendEscape) shell.input(Buffer.from([7, 7]));
  }
  function confirmExit() {
    view.confirmation = { action: "exit", room: view.rooms[view.room], terminal: shell };
    if (shell) {
      shell.dispose();
      shell = undefined;
      last = "";
      write(enter);
    }
    render();
  }
  function confirmRemoval(room: RoomView, action: "close" | "project" | "forget") {
    const rooms = action === "project" ? view.rooms.filter(r => r.project === room.project) : [room];
    view.confirmation = { action, room, rooms };
    render();
  }
  function ask(label: string, submit: (value: string) => Promise<void>, value = "") {
    input = { label, submit, value };
  }
  function updateTeam(room: RoomView, update: (store: TeamStore) => void) {
    return withLineupLock(room, () => {
      checkRegistration(root, room);
      const store = new TeamStore(room.dir);
      try { update(store); } finally { store.close(); }
    });
  }
  function selectRoom(index: number) {
    const room = view.rooms[index];
    if (!room || index === view.room) return;
    view.room = index;
    target = room.dir;
    view.unit = Math.max(0, room.units.findIndex(u => u.id === room.driver));
    view.warnings = [];
    view.note = "";
    lastCheck = 0;
    refresh();
  }
  function commands(key: string) {
    const room = view.rooms[view.room];
    const unit = room?.units[view.unit];
    view.note = "";
    if (key === "?") { view.help = !view.help; return; }
    if (view.help) {
      if (key === "\x1b") view.help = false;
      return;
    }
    if (key === "n") return ask("New room name", async name => {
      const cwd = room ? (await reopenWorkspace(root, room)).cwd : process.cwd();
      const plan = planWorkspace(root, cwd, name);
      if (plan.existing) throw new Error(plan.closed ? "Reopen with abg start --room " + name : "That room already exists.");
      const created = await openWorkspace(root, cwd, name);
      target = created.dir;
      lastCheck = 0;
      await startClients(root, created, lineup(root, created.project), { instructions, defaults: true });
    });
    if (!room) return;
    if (key === "c" || key === "C" || key === "\x1b[3~") {
      return confirmRemoval(room, key === "C" ? "project" : key === "c" ? "close" : "forget");
    }
    if (key === "\x1b[D" || key === "\x1b[C" || key === "\t") {
      const n = view.rooms.length;
      selectRoom((view.room + (key === "\x1b[D" ? -1 : 1) + n) % n);
    }
    if ((key === "\x1b[A" || key === "\x1b[B") && unit) {
      view.unit = (view.unit + (key === "\x1b[A" ? -1 : 1) + room.units.length) % room.units.length;
    }
    if ((key === "\r" || key === "\x07") && unit) open(room, unit, key === "\x07");
    if (key === "r") ask(`Rename room ${room.name}`, async name => {
      await renameRoom(root, room, name);
      lastCheck = 0;
    });
    if (key === "g") ask("Objective", text => updateTeam(room, store => store.setGoal(text)));
    if (key === "d" && unit) ask(`Make ${unit.id} driver? Type yes`, async answer => {
      if (answer === "yes") await updateTeam(room, store => store.setDriver(unit.id));
    });
    if (key === "+") ask("Agent command", async command => {
      const active = await reopenWorkspace(root, room);
      await startClients(root, active, [command], { instructions, add: true });
    });
    if (key === "l" && unit) {
      const session = room.sessions.find(s => s.id === unit.id);
      if (!session) view.note = "Use abg run --name to name an agent in a separate terminal.";
      else input = {
        label: `Label for ${unit.id} (blank clears)`,
        value: room.labels?.get(unit.id) ?? "",
        allowEmpty: true,
        submit: value => labelSeat(room, session, value),
      };
    }
    if (key === "\r" && !room.units.length) {
      const previous = savedTeam(room).map(s => s.command);
      const defaults = previous.length ? previous : lineup(root, room.project);
      const suggested = defaults.join(" ");
      ask("Start these agents", async names => {
        const active = await reopenWorkspace(root, room);
        const replace = names !== suggested;
        await startClients(root, active, replace ? names.split(/\s+/) : defaults, { instructions, replace });
      }, suggested);
    }
    if (key === "x" && unit) {
      const current = room.sessions.find(s => s.id === unit.id);
      if (!current) view.note = "Stop this agent in its own terminal.";
      else ask(`Stop ${unit.id}? Type yes`, async answer => {
        if (answer === "yes") await stopSessions(room.dir, [current]);
      });
    }
  }
  const decoder = new StringDecoder("utf8");
  const resizeView = () => {
    if (shell) shell.resize();
    else render();
  };
  await new Promise<void>((complete, fail) => {
    const timer = setInterval(refresh, 1200);
    let escapeTimer: ReturnType<typeof setTimeout> | undefined;
    function close(error?: unknown) {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(escapeTimer);
      shell?.dispose();
      stdin.off("data", data);
      stdin.off("end", quit);
      stdout.off("resize", resizeView);
      for (const signal of signals) process.off(signal, quit);
      stdin.setRawMode(false);
      stdin.pause();
      write(exit);
      if (error) fail(error);
      else complete();
    }
    const quit = () => close();
    const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
    function handleKey(key: string) {
      if (!key || busy || shell || done) return;
      const request = view.confirmation;
      if (request) {
        if (key === "\x1b" || key === "\x11" || key === "\x03") {
          view.confirmation = undefined;
          shell = request.action === "exit" ? request.terminal : undefined;
          if (shell) shell.reconnect(key === "\x11");
          else refresh();
        } else if (key === "\r" && stdout.columns >= 45 && stdout.rows >= 12) {
          busy = true;
          request.stopping = true;
          render();
          const action = request.action === "exit"
            ? request.room?.sessions.length ? stopRoom(request.room, request.room.sessions) : Promise.resolve()
            : closeRooms(root, request.rooms, request.action === "forget");
          action.then(() => {
            if (request.action === "exit") return quit();
            const project = basename(request.room.project);
            view.note = request.action === "forget" ? "Room forgotten."
              : request.action === "project" ? `Project closed · ${project}`
              : `Room closed · ${project} / ${request.room.name}`;
          }, error => {
            input = undefined;
            view.help = false;
            view.note = String(error);
          }).finally(() => {
            busy = false;
            view.confirmation = undefined;
            refresh();
          });
        }
        return;
      }
      if (key === "\x11") return confirmExit();
      if (key === "\x03" || (!input && key.toLowerCase() === "q")) return quit();
      if (!input) commands(key.length === 1 && key !== "C" ? key.toLowerCase() : key);
      else if (key === "\x1b") input = undefined;
      else if (key === "\x7f" || key === "\b") input.value = Array.from(input.value).slice(0, -1).join("");
      else if (key === "\r") {
        const { submit, value, allowEmpty } = input;
        input = undefined;
        if (allowEmpty || value.trim()) {
          busy = true;
          submit(value.trim()).catch(error => { view.note = String(error); }).finally(() => { busy = false; refresh(); });
        }
      } else if (!key.includes("\x1b")) input.value = (input.value + clean(key)).slice(0, 4000);
      render();
    }
    function mouse(button: number, x: number, y: number) {
      if (busy || shell || done) return;
      if ((button === 64 || button === 65) && !input && !view.help && !view.confirmation) {
        const overRooms = targets.some(t => ("room" in t || "close" in t) && x < t.x + t.width);
        return handleKey(overRooms ? (button === 64 ? "\x1b[D" : "\x1b[C") : (button === 64 ? "\x1b[A" : "\x1b[B"));
      }
      if (button !== 0) return;
      const hit = targets.find(t => t.y === y && x >= t.x && x < t.x + t.width);
      if (!hit) return;
      if ("key" in hit) return handleKey(hit.key);
      if ("close" in hit) return confirmRemoval(view.rooms[hit.index], hit.close);
      if ("room" in hit) selectRoom(hit.room);
      else {
        view.unit = hit.unit;
        view.note = "";
        render();
      }
    }
    let prefix = "";
    function data(bytes: Buffer) {
      try {
        if (shell) return shell.input(bytes);
        // A read may contain half an escape sequence or several keystrokes.
        // Both normal and application cursor keys can arrive after Ctrl+G.
        clearTimeout(escapeTimer);
        const text = prefix + decoder.write(bytes);
        prefix = text.match(/\x1b(?:O|\[<?[\d;]{0,32})?$/)?.[0] ?? "";
        if (prefix === "\x1b") {
          // Give a split arrow a chance to complete before cancelling a prompt.
          escapeTimer = setTimeout(() => {
            prefix = "";
            handleKey("\x1b");
          }, 60);
        }
        const complete = text.slice(0, text.length - prefix.length);
        let next = 0;
        for (const match of complete.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([mM])|\x1b(?:\[|O)([ABCD])|\t/g)) {
          handleKey(complete.slice(next, match.index));
          if (match[5]) handleKey("\x1b[" + match[5]);
          else if (match[0] === "\t") handleKey("\t");
          else if (match[4] === "M") mouse(Number(match[1]), Number(match[2]), Number(match[3]));
          next = match.index + match[0].length;
        }
        handleKey(complete.slice(next));
      } catch (error) { view.note = String(error); render(); }
    }
    try {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", data);
      stdin.on("end", quit);
      stdout.on("resize", resizeView);
      for (const signal of signals) process.on(signal, quit);
      write(enter);
      refresh();
    } catch (error) { close(error); }
  });
}
