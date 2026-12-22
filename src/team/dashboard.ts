import { agentPanel, asked, origin, since, spread, wrap, type Part } from "./agent-panel";
import { agentMark, agentRole, agentsIn, clean, inboxLabel, palette, roomMark, shortPath, undelivered, type Agent } from "./room-sidebar";
import { RoomTerminal, clear, restore } from "./room-terminal";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { BUILTINS } from "./clients";
import { CHANGED, editSeat, labelSeat, sameAgent, savedTeam, withLineupLock, type Seat } from "./lineup";
import { lineup, startClients } from "../cli/start";
import { closeRooms, stopAgent } from "./room-actions";
import { choices, closeRequest, renderCloseMenu, selectedRooms, type Action, type CloseRequest } from "./close-menu";
import { peek, sessions, type Session } from "./sessions";
import { TeamStore } from "./store";
import { checkRegistration, checkoutRoot, currentBranch, listWorkspaces, openWorkspace, overlaps, planWorkspace,
  refreshWorkspace, renameRoom, reopenWorkspace, type Workspace } from "./workspace";

const esc = "\x1b[";
const reset = esc + "0m";
const enter = restore + esc + "?1049h" + esc + "?25l" + esc + "?1000h" + esc + "?1006h" + clear;
const exit = restore + esc + "?1049l";
type State = ReturnType<TeamStore["status"]>;
export type RoomView = Workspace & Pick<State, "goal" | "driver" | "units"> & Partial<Pick<State, "goalUpdate">> & {
  sessions: Session[];
  labels?: Map<string, string>;
  /** Saved agents that are not running. */
  stopped?: Agent[];
  /** Agents that never get full permissions. */
  pinned?: Set<string>;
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
  confirmation?: CloseRequest;
  /** What the selected agent's terminal showed last. */
  screen?: { socket: string; lines: string[] };
}
type CloseTarget = { close: "room" | "project" | "agent"; index: number };
export type DashboardTarget = { x: number; y: number; width: number } &
  ({ room: number } | { unit: number } | { key: string } | { scope: Action } | CloseTarget);

const shortcuts = [
  ["← →", "Switch rooms", "Ctrl+S", "Next agent"],
  ["↑ ↓", "Select an agent", "Ctrl+A", "Previous agent"],
  ["Enter", "Open agent or reopen room", "Click name", "Switch agents"],
  ["Double click", "Same as Enter", "Click ×", "Stop an agent"],
  ["N", "Create a room", "Scroll sidebar", "Browse agents"],
  ["R", "Rename the selected room", "F7", "Toggle full screen"],
  ["G", "Set a new objective", "Ctrl+G", "Return to rooms"],
  ["C", "Close agents or rooms", "Ctrl+G twice", "Send Ctrl+G to agent"],
  ["Delete", "Forget room permanently", "Ctrl+Q", "Open the close menu"],
  ["+", "Add an agent", "Ctrl+Q twice", "Send Ctrl+Q to agent"],
  ["X or ×", "Stop or remove an agent", "", ""],
  ["D", "Choose the driver", "Agent states", ""],
  ["L", "Label the selected agent", "▲ ● ○", "Needs you, working, idle"],
  ["P", "Limit its permissions", "◌ ·", "Not started, stopped"],
  ["Q", "Detach, agents keep going", "•2  !", "Unread, not delivered"],
];

/** The shortcuts, in a panel over the dashboard if the window has the room. */
function helpScreen(width: number, height: number, over: boolean) {
  const { cell, accent, ink, muted, pane, bg, white } = palette;
  const lines: string[] = [];
  const size = over ? 104 : width;
  const base = over ? pane : bg;
  const tall = height >= shortcuts.length + 4;
  if (width >= 85 && height >= shortcuts.length + 2) {
    const half = Math.floor(size / 2) + 1;
    if (tall) lines.push(cell("", size, ink, base));
    lines.push(cell("   Dashboard", half, white, base, true) + cell("Inside a room", size - half, white, base, true));
    lines.push(cell("", size, ink, base));
    for (const [key, action, native, description] of shortcuts) {
      const title = native && !description;
      lines.push(cell("   " + key, 17, accent, base, true) + cell(action, half - 17, muted, base)
        + cell(native, title ? size - half : 16, title ? white : accent, base, true)
        + (title ? "" : cell(description, size - half - 16, muted, base)));
    }
    if (tall) lines.push(cell("", size, ink, base));
  } else {
    for (const line of ["  Dashboard", "  ← → Rooms   ↑ ↓ Agents   Enter Open/reopen", "  N New room   R Rename room   G Goal",
      "  C Close… Agent, Room, Project or All", "  Q Detach   Delete Forget room permanently",
      "  + Add agent   L Label   X Stop or remove", "  D Driver  P Permissions  Ctrl+Q Close menu",
      "  Inside a room", "  Ctrl+S Next   Ctrl+A Previous   × Stop",
      "  Ctrl+G Rooms   Ctrl+Q Close menu",
      "  F7 Full screen   Double Ctrl+G/Q to send"]) {
      const title = line === "  Dashboard" || line === "  Inside a room";
      lines.push(cell(line, width, title ? white : muted, bg, title));
    }
  }
  let frame = "";
  if (over) {
    const top = Math.floor((height - lines.length) / 2);
    for (const [i, line] of lines.entries()) frame += esc + (top + i + 1) + ";" + (Math.floor((width - size) / 2) + 1) + "H" + line;
    return frame;
  }
  for (let i = 0; i < height; i++) frame += esc + (i + 1) + ";1H" + (lines[i] ?? cell("", width));
  return frame;
}

function activityOf(agent: Agent, session: Session | undefined, stopped: boolean) {
  // Enter starts all agents of a stopped room, not only the selected one.
  if (agent.stopped) return stopped ? "" : "Press Enter to start it again";
  if (agent.state === "asking") return agent.status || agent.task || "Press Enter to answer it in its terminal";
  if (agent.state === "not started" && !agent.status && !agent.task) return "Starts when you open it or when the driver gives it work";
  return agent.status || agent.task || origin(session);
}

/** The states in a room in words, the most urgent first. Without the space for
 * all, the quiet ones at the end go. */
function countStates(room: RoomView, width = Infinity): Part[] {
  const { amber, green, red, muted } = palette;
  const count = (state: string) => room.units.filter(u => u.state === state).length;
  const unopened = count("not started");
  const rest = room.units.length - count("asking") - count("working") - unopened;
  const stuck = room.units.filter(undelivered).length;
  const parts: [number, string, string][] = [
    [count("asking"), count("asking") === 1 ? "needs you" : "need you", amber], [stuck, "with undelivered mail", red],
    [count("working"), "working", green], [rest, "idle", muted], [unopened, "not started", muted], [room.stopped?.length ?? 0, "stopped", muted],
  ];
  const shown = parts.filter(([n]) => n);
  const size = () => shown.reduce((sum, [n, word]) => sum + `${n} ${word}, `.length, -2);
  while (size() > width && shown.at(-1)![2] === muted && shown.length > 1) shown.pop();
  return shown.map(([n, word, color], i, all) => (
    { text: n + " " + word + (i < all.length - 1 ? ", " : ""), color, bold: color !== muted }));
}

function footerActions(view: View, width: number, y: number, targets: DashboardTarget[]) {
  const { cell, accent, ink, muted, pane } = palette;
  const wide = width >= 85;
  const actions: [string, string, string?][] = [];
  // Actions on a room or an agent sit next to it. Only what applies to the
  // whole window is on the right.
  let left = 0;
  if (view.confirmation) {
    if (!view.confirmation.stopping) {
      actions.push(["Enter Confirm", "\r"], ["Esc Cancel", "\x1b"]);
      if (choices(view.confirmation).length > 1) actions.push([wide ? "↑ ↓ Choose" : "↑↓ Choose", "\x1b[B", "\x1b[A"]);
      if (view.confirmation.terminal && width >= 55) actions.push(["Ctrl+Q Send to agent", "\x11"]);
    }
    left = actions.length;
  } else if (view.help) {
    actions.push(["? / Esc Close shortcuts", "?"]);
    left = 1;
  } else if (view.prompt) {
    actions.push(["Enter Confirm", "\r"], ["Esc Cancel", "\x1b"]);
    left = 2;
  } else {
    const selected = view.rooms[view.room];
    if (selected) {
      const agent = agentsIn(selected)[view.unit];
      if (!selected.units.length) actions.push(["Enter Reopen", "\r"]);
      else {
        actions.push([agent?.stopped ? "Enter Start" : agent?.state === "asking" ? "Enter Answer" : "Enter Open", "\r"],
          [wide ? "↑ ↓ Agents" : "↑↓ Agents", "\x1b[B", "\x1b[A"]);
      }
      actions.push([wide ? "← → Rooms" : "←→ Rooms", "\x1b[C", "\x1b[D"]);
    }
    actions.push([wide ? "N New room" : "N New", "n"]);
    left = actions.length;
    actions.push([width >= 50 ? "? Help" : "?", "?"], ["Q Detach", "q"], ["C Close…", "c"]);
  }
  let x = wide ? 4 : 3;
  // Keep New, Open, Help, Detach and Close reachable even at 45 columns.
  const required = (gap: number) => actions.reduce((sum, [text]) => sum + Bun.stringWidth(text) + gap, x - 1 - gap);
  for (const key of ["\x1b[B", "\x1b[C"]) {
    if (required(2) <= width) break;
    const index = actions.findIndex(action => action[1] === key);
    if (index >= 0) { actions.splice(index, 1); left--; }
  }
  const gap = wide && required(3) <= width ? 3 : 2;
  const slack = Math.max(0, width - required(gap) - (wide ? 3 : 2));
  let output = cell("", x - 1, ink, pane);
  for (const [index, [label, key, previous]] of actions.entries()) {
    if (index === left) {
      output += cell("", slack, ink, pane);
      x += slack;
    }
    const size = Bun.stringWidth(label);
    if (previous) targets.push({ x, y, width: 1, key: previous });
    targets.push({ x, y, width: size, key });
    const keySize = previous ? (wide ? 3 : 2) : label.split(" ")[0].length;
    output += cell(label.slice(0, keySize), keySize, accent, pane, true)
      + cell(label.slice(keySize), size - keySize, index ? muted : ink, pane, !index);
    x += size;
    const spacing = Math.min(gap, width - x + 1);
    output += cell("", spacing, ink, pane);
    x += spacing;
  }
  return output + cell("", width - x + 1, ink, pane);
}

/** The dashboard behind a question, kept for orientation. */
function dimmed(frame: string) {
  const base = palette.well.split(";").map(Number);
  return frame.replace(/;2;(\d+);(\d+);(\d+)/g, (_, ...rgb) =>
    ";2;" + base.map((to, i) => Math.round(to + (Number(rgb[i]) - to) * 0.35)).join(";"));
}

/** The rooms by project. Each gets a line about its agents while all fit. */
function roomList(view: View, width: number, height: number) {
  const { cell, ink, white, muted, faint, accent, amber, red, pane, focus, rule } = palette;
  const lines: { text: string; room?: number; close?: CloseTarget }[] = [];
  const projects = new Set(view.rooms.map(room => room.project)).size;
  const roomy = width >= 22 && projects * 2 + view.rooms.length * 3 < height;
  const margin = width < 22 ? 1 : 3;
  // Rooms belong to the project above them.
  const indent = margin + (width < 22 ? 1 : 2);
  // The close button keeps the same distance to the edge as the text.
  const end = width < 22 ? 0 : 2;
  let active = 0;
  let previous = "";
  let above = pane;
  /** The row between two entries. The highlight takes a quarter of it. Only the
   * lower part is drawn: many fonts leave a gap above a block, few below it. */
  const seam = (below: string, room: number) => {
    lines.push({ room, text: cell(above === below ? "" : (below === focus ? "▂" : "▆").repeat(width), width, below, above) });
    above = below;
  };
  for (const [index, room] of view.rooms.entries()) {
    if (room.project !== previous) {
      // The edge of a highlight separates two projects as well as a line does.
      if (above === focus) seam(pane, index - 1);
      else if (roomy) lines.push({ text: cell(" ".repeat(margin) + "─".repeat(width - margin * 2), width, rule, pane) });
      else if (previous || height >= 20) lines.push({ text: cell("", width, muted, pane) });
      // The slash says directory, as in a file listing.
      const name = " ".repeat(margin) + basename(room.project);
      const size = Math.min(Bun.stringWidth(clean(name)), width - 4 - end);
      lines.push({ text: cell(name, size, white, pane, true) + cell("/", width - 3 - end - size, muted, pane) + cell(" × ", 3 + end, faint, pane),
        close: { close: "project", index } });
      previous = room.project;
    }
    const current = index === view.room;
    const color = current ? focus : pane;
    if (roomy) seam(color, above === focus ? index - 1 : index);
    const close = current ? { close: "room" as const, index } : undefined;
    const unread = room.units.reduce((n, member) => n + member.unread, 0);
    const wake = room.units.some(undelivered);
    const label = roomy ? "" : inboxLabel(unread, room.units.some(member => member.wake));
    const mark = roomMark(room.units);
    const bar = cell(current ? "▌" : "", indent, accent, color);
    if (current) active = lines.length;
    lines.push({ room: index, close, text: bar + cell(mark.glyph, 2, mark.color, color, true)
      + cell(room.name, width - label.length - indent - 6 - end, room.units.length || current ? ink : muted, color, current || mark.color === amber)
      + cell(label ? " " + label : "", label.length + 1, wake ? red : muted, color, wake)
      + cell(current ? " × " : "", 3 + end, muted, color) });
    if (!roomy) continue;
    const [state] = room.units.length ? countStates(room) : [];
    const words = state ? state.text.replace(/, $/, "") + (unread && !wake && state.color === muted ? `, ${unread} unread` : "") : "Stopped";
    lines.push({ room: index, text: bar + cell("  " + words, width - indent, state?.color ?? muted, color) });
  }
  if (above === focus) seam(pane, view.room);
  return { lines, active, end };
}

export function renderDashboard(view: View, width: number, height: number, targets: DashboardTarget[] = []): string {
  targets.length = 0;
  const { cell, ink, muted, faint, accent, bg, amber, red, pane, focus, white } = palette;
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
  const footer = targets.length;
  const behind = () => dimmed(renderDashboard({ ...view, confirmation: undefined, help: false, prompt: undefined, note: "" }, width, height));
  if (view.confirmation) {
    const over = width >= 85 && height >= 24;
    return clear + (over ? behind() : "") + renderCloseMenu(view.confirmation, width, height - barHeight, targets, over) + actions;
  }
  if (view.help) {
    const over = width >= 112 && height >= shortcuts.length + 10;
    return (over ? behind() : "") + helpScreen(width, height - barHeight, over) + actions;
  }
  const selected = view.rooms[view.room];
  const members = agentsIn(selected);
  const unit = members[view.unit];
  // Another room can have an agent with the same ID.
  const screen = view.screen && view.screen.socket === selected?.sessions.find(s => s.id === unit?.id)?.socket ? view.screen.lines : [];
  const wide = width >= 85;
  const sidebar = wide ? Math.min(32, Math.floor(width * 0.21)) : 0;
  const pad = wide ? 3 : 2;
  // A wide window shows the selected agent next to the list, not below it.
  const split = width >= 160 && !!unit;
  const content = split ? Math.min(92, Math.max(64, Math.floor((width - sidebar) * 0.42))) - pad * 2 : width - sidebar - pad * 2;
  const note = view.note || (process.env.AGENTBRIDGE_SAFE === "0"
    ? "AGENTBRIDGE_SAFE=0: new agents start with full access" : "");
  // A standing note gets a single line. It has no news.
  const noteHeight = view.prompt || view.note ? barHeight : Number(!!note);
  const rows = height - barHeight - noteHeight;
  const spacious = height >= 24;
  const start = spacious ? 2 : 1;
  const names = roomList(view, sidebar, rows - start);
  const lines: string[] = [];
  /** The list shows the whole status of the selected agent. */
  let listed = false;
  const line = (s = "", color = ink, bold = false) => lines.push(cell(s, content, color, bg, bold));
  const left = sidebar + pad + 1;
  const hitAt = (from: number, y: number) => (key: string, x: number, size: number) => {
    if (!view.prompt) targets.push({ x: from + x, y, width: size, key });
  };
  const between = (a: Part[], b: Part[]) => lines.push(spread(a, b, content, bg, hitAt(left, lines.length + 1)));
  if (spacious) line();
  if (selected) {
    between([{ text: basename(selected.project) + " / ", color: muted }, { text: selected.name, color: white, bold: true }],
      [{ text: "R Rename", key: "r" }]);
    const branch = (selected.branch || "none") + (selected.base ? `, worktree from ${selected.base} ${selected.commit?.slice(0, 8)}` : "");
    const folder = (rest: number) => shortPath(selected.cwd, Math.max(20, content - rest));
    if (height >= 44) {
      between([{ text: "Directory  ", color: muted }, { text: folder(11) }], []);
      between([{ text: "Branch     ", color: muted }, { text: branch }], []);
    } else if (spacious) {
      // A second line could cost the question of a waiting agent its place.
      between([{ text: "Directory  ", color: muted }, { text: folder(22 + Bun.stringWidth(branch)) }, { text: "   Branch  ", color: muted }, { text: branch }], []);
    } else line(folder(9 + Bun.stringWidth(branch)) + ", branch " + branch, muted);
    const shared = view.rooms.filter(r => r !== selected && r.units.length && checkoutRoot(r) === checkoutRoot(selected));
    if (shared.length) line("Shares its files with " + shared.map(r => r.name).join(", "), muted);
    for (const warning of view.warnings.slice(0, 2)) line("! " + warning, amber);
    if (spacious) line();
    // The objective is the headline. It needs no title.
    if (selected.goal) for (const part of wrap(selected.goal, content, height >= 40 ? 5 : spacious ? 3 : 1)) line(part, white, true);
    else line("No objective yet. Give an agent a task, or set one here.", muted);
    if (spacious) {
      const { by, at } = selected.goalUpdate ?? {};
      between([{ text: selected.goal && at ? `Set ${by ? "by " + by + " " : ""}${since(at) ? since(at) + " ago" : "just now"}` : "", color: muted }],
        [{ text: selected.goal ? "G Change objective" : "G Set objective", key: "g" }]);
    }
    if (rows > 10) line();
    const add = "+ Add agent";
    between([{ text: "Agents  ", color: accent, bold: true }, ...(selected.units.length ? countStates(selected, content - 11 - add.length) : [])], [{ text: add, key: "+" }]);
    if (split && spacious) line();
    if (!selected.units.length) {
      line(members.length ? "Room stopped. Press Enter to start its agents again."
        : "Room stopped. Press Enter to reopen or + to add an agent.", muted);
    }
    const remaining = rows - lines.length;
    const activity = members.map(item => activityOf(item, selected.sessions.find(s => s.id === item.id), !selected.units.length));
    // Give each agent lines for its activity and some air while everything
    // fits, then only a line, then none. Below them comes the selected agent.
    const layouts = [[3, 1], [2, 1], [1, 1], [1, 0]].map(([limit, air]) => {
      const rowsOf = activity.map(text => wrap(text, content - 7, limit));
      return { limit, rowsOf, air, used: rowsOf.reduce((n, parts) => n + 1 + parts.length + air, 0) };
    });
    const isListed = (agent: Agent | undefined, limit = 0) => !!agent
      && Bun.wrapAnsi(clean(agent.status), content - 7, { hard: true }).split("\n").length <= limit;
    const detail = spacious ? 2 : 1;
    // Leave room for the longest details, so that the list stays in place
    // when the selection moves.
    const below = (limit?: number) => split || !unit ? 0 : 1 + Math.max(...members.map(member => {
      const about = agentPanel(selected, member, [], { width: content, height: 0, listed: isListed(member, limit), detail }, () => {}).length;
      // A tighter list is better than a question that doesn't show.
      return member.state === "asking" ? Math.max(about, asked) : about;
    }));
    const fits = spacious && unit && selected.units.length
      ? layouts.find(l => l.used <= remaining && l.used + below(l.limit) <= remaining) : undefined;
    listed = isListed(unit, fits?.limit);
    // Show every agent before all the details of one.
    const free = remaining - members.length;
    const details = split ? Number(free < 0) : Math.min(below(fits?.limit), spacious ? (free < 3 ? 5 : free) : rows > 10 ? 5 : 2);
    const maxUnits = fits ? members.length : Math.max(1, remaining - details);
    const offset = fits ? 0 : Math.max(0, view.unit - maxUnits + 1);
    const name = (agent: Agent) => {
      const label = selected.labels?.get(agent.id);
      // The panel names both. Leave a single line to the activity.
      return label ? fits ? label + "  " + agent.id : label : agent.id;
    };
    const widest = (texts: string[]) => Math.max(...texts.map(text => Bun.stringWidth(clean(text))));
    const idWidth = Math.min(widest(members.map(name)) + 2, Math.floor(content * 0.37)) + (fits ? 2 : 0);
    const roleWidth = widest(members.map(m => agentRole(m, selected.driver).word)) + 2;
    const inboxWidth = fits ? 0 : widest(members.map(m => inboxLabel(m.unread, !!m.wake))) + 1;
    for (const [index, item] of members.slice(offset, offset + maxUnits).entries()) {
      const chosen = item === unit;
      const base = chosen ? focus : bg;
      const session = selected.sessions.find(s => s.id === item.id);
      const mark = agentMark(item);
      const role = agentRole(item, selected.driver);
      const asking = item.state === "asking";
      const inbox = inboxLabel(item.unread, !!item.wake);
      const bar = cell(chosen ? "▌" : "", 1, accent, base);
      const age = item.stopped ? "" : since(item.stateAt);
      const state = mark.word && age && item.state !== "not started" ? mark.word + " " + age : mark.word;
      const stoppable = item.stopped || session;
      const parts = fits?.rowsOf[offset + index] ?? [];
      const size = parts.length + 1 + (fits?.air ?? 0);
      if (!view.prompt) {
        const y = lines.length + 1;
        targets.push({ x: left, y, width: content - (stoppable ? 3 : 0), unit: offset + index });
        if (stoppable) targets.push({ x: left + content - 3, y, width: 3, close: "agent", index: offset + index });
        for (let i = 1; i <= parts.length; i++) targets.push({ x: left, y: y + i, width: content, unit: offset + index });
      }
      const head = bar + cell(mark.glyph, 2, mark.color, base, true)
        + cell(name(item), idWidth, item.stopped ? muted : ink, base, chosen || !!fits) + cell(role.word, roleWidth, role.color, base);
      const free = content - 3 - idWidth - roleWidth - 3;
      const stop = cell(stoppable ? " × " : "", 3, chosen ? muted : faint, base);
      if (!fits) {
        const doing = item.stopped ? "Stopped" : asking ? "Needs you" : activity[offset + index] || state;
        lines.push(head + cell(doing, free - inboxWidth, asking ? amber : chosen ? ink : muted, base, asking)
          + cell(" " + inbox, inboxWidth, undelivered(item) ? red : ink, base, !!item.wake) + stop);
        continue;
      }
      // Solid amber is the one loud thing on the screen.
      const chip = asking ? ` ${state} ` : state;
      const shown = Math.min(Bun.stringWidth(chip), free);
      const mail = item.unread ? item.unread + " unread" + (undelivered(item) ? ", not delivered" : item.wake ? ", waiting" : "") : "";
      const mailWidth = mail && mail.length + 3 < free - shown ? mail.length + 3 : 0;
      lines.push(head + cell("", free - shown - mailWidth, ink, base) + cell(mail, mailWidth, undelivered(item) ? red : muted, base)
        + cell(chip, shown, asking ? palette.well : mark.color, asking ? amber : base, asking) + stop);
      for (const part of parts) lines.push(bar + cell("  " + part, content - 1, chosen ? ink : muted, base));
      if (size > parts.length + 1) line();
    }
    const hidden = [[offset, "above"], [members.length - offset - maxUnits, "below"]] as const;
    const more = hidden.filter(([n]) => n > 0).map(([n, where]) => `${n} more ${where}`).join(", ");
    if (split && more) line("   " + more, muted);
    if (unit && !split) {
      if (rows > 10 && !fits?.air) line(more && "   " + more, muted);
      const y = lines.length + 1;
      lines.push(...agentPanel(selected, unit, screen, { width: content, height: rows - lines.length, listed, detail },
        (i, key, x, size) => hitAt(left, y + i)(key, x, size)));
    }
  } else {
    line(view.hasClosedRooms ? "No open rooms." : "No local rooms yet.", white, true);
    line();
    if (view.hasClosedRooms) {
      line("List saved rooms with abg pairs.", muted);
      line("Reopen with abg start --room NAME.", muted);
    }
    line("Press N to create a room here.", muted);
    line(shortPath(process.cwd()));
  }
  // The panel on the right is a surface of its own, down to the action bar.
  const side = width - sidebar - content - pad * 2;
  const panel = split && selected && unit ? agentPanel(selected, unit, screen,
    { width: side - pad * 2, height: rows - 2, background: pane, listed, detail: 3 },
    (i, key, x, size) => hitAt(width - side + pad + 1, i + 2)(key, x, size)) : [];
  // A small window cuts the last lines. Nothing hidden may take a click.
  targets.push(...targets.splice(footer).filter(hit => hit.y <= rows));
  const first = Math.max(0, names.active - rows + start + 1);
  let output = "";
  for (let i = 0; i < rows; i++) {
    output += esc + (i + 1) + ";1H";
    if (sidebar) {
      const entry = i >= start ? names.lines[first + i - start] : undefined;
      if (!view.prompt && entry) {
        const { room, close } = entry;
        if (close) targets.push({ x: sidebar - 2 - names.end, y: i + 1, width: 3, ...close });
        if (room !== undefined) targets.push({ x: 1, y: i + 1, width: close ? sidebar - 3 - names.end : sidebar, room });
      }
      output += i === start - 1 ? cell("   AgentBridge", sidebar, accent, pane, true) : entry?.text ?? cell("", sidebar, muted, pane);
    }
    output += cell("", pad) + (lines[i] ?? cell("", content)) + cell("", pad);
    if (split) output += cell("", pad, ink, pane) + (panel[i - 1] ?? cell("", side - pad * 2, ink, pane)) + cell("", pad, ink, pane);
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
    } else text = cell(indent + note, width, !view.note ? muted : /^\w*Error: /.test(note) ? red : ink);
    output += noteHeight === barHeight ? band(actionY - barHeight, text, blank, blank) : row(rows + 1, text);
  }
  return output + actions;
}

function stoppedAgent(seat: Seat): Agent {
  return { id: seat.id, client: basename(seat.command).replace(/\.exe$/i, ""), stopped: seat, status: "", state: "", stateAt: 0, access: "",
    role: "unassigned", task: "", files: [], capabilities: [], listed: "never", unread: 0, wake: "" };
}

function readRoom(room: Workspace): RoomView {
  const store = TeamStore.existing(room.dir);
  try {
    const current: RoomView = { ...room, goal: null, units: [], driver: null, ...store?.status(), sessions: sessions(room.dir) };
    // Keep other rooms accessible if a saved lineup needs repair.
    try {
      const seats = savedTeam(room);
      const managed = new Set(current.sessions.map(s => s.id));
      // A later join can introduce an ID matching an older label. IDs win.
      const ids = new Set(current.units.map(u => u.id.toLowerCase()));
      current.stopped = seats.filter(seat => !ids.has(seat.id.toLowerCase())).map(stoppedAgent);
      current.pinned = new Set(seats.filter(seat => seat.safe).map(seat => seat.id));
      current.labels = new Map();
      for (const { id, label } of seats) {
        if (label && (managed.has(id) || !ids.has(id.toLowerCase())) && !ids.has(label.toLowerCase())) current.labels.set(id, label);
      }
    } catch { /* Label edits and launches report lineup errors. */ }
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
  let reading: { socket: string } | undefined;
  /** Reads the selected agent's screen for the dashboard. Only the last read counts. */
  function look() {
    const room = view.rooms[view.room];
    const session = room && sessionOf(room, agentsIn(room)[view.unit]);
    if (view.screen && view.screen.socket !== session?.socket) view.screen = undefined;
    if (!session || session.mode !== "terminal" || reading?.socket === session.socket) return;
    const { socket } = session;
    const read = reading = { socket };
    void peek(session, 120).then(lines => {
      if (reading !== read) return;
      reading = undefined;
      const now = view.rooms[view.room];
      if (now && sessionOf(now, agentsIn(now)[view.unit])?.socket !== socket) return;
      view.screen = { socket, lines };
      render(false);
    });
  }
  const render = (fresh = true) => {
    if (shell || done) return;
    if (fresh && !view.confirmation && !view.help) look();
    view.prompt = input;
    const frame = renderDashboard(view, stdout.columns, stdout.rows, targets);
    if (frame !== last) { write(frame); last = frame; }
  };
  function refresh() {
    // A timer can see a half-started team while input is still disabled.
    // The operation refreshes the dashboard once it has settled.
    if (done || busy) return;
    if (view.confirmation) {
      // What a stop costs can change while the question is open.
      const { room, agent } = view.confirmation;
      try {
        const current = agent && !agent.stopped && readRoom(room);
        const unit = current && current.units.find(u => u.id === agent.id);
        if (unit && sameAgent(sessionOf(current, agent), sessionOf(room, agent))) {
          view.confirmation.agent = unit;
          room.driver = current.driver;
        }
      } catch { /* The action itself reports what is wrong. */ }
      return render();
    }
    try {
      if (shell) {
        const saved = refreshWorkspace(root, view.rooms[view.room]);
        if (!saved || saved.closed) return back();
        const current = readRoom(saved);
        view.rooms[view.room] = current;
        view.unit = Math.max(0, agentsIn(current).findIndex(u => u.id === shell?.selected));
        shell.refresh(current);
        return;
      }
      const previous = view.rooms[view.room];
      let selectedId: string | undefined = agentsIn(previous)[view.unit]?.id;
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
      view.unit = Math.max(0, agentsIn(room).findIndex(u => u.id === (selectedId ?? room.driver)));
      if (room && Date.now() - lastCheck > 5000) {
        lastCheck = Date.now();
        view.warnings = overlaps(room, view.rooms).flatMap(peer => [
          `Room ${peer.room} works on the same files: ${peer.files.join(", ")}`,
          ...(peer.details ?? []).map(owner => `${owner.id} there: ${owner.task}`),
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
  function sessionOf(room: RoomView, agent: Agent | undefined) {
    return room.sessions.find(s => s.id === agent?.id);
  }
  function open(room: RoomView, unit: Agent, sendEscape = false) {
    const session = sessionOf(room, unit);
    if (!session || session.mode === "background") {
      view.note = session ? "Background agent. Send a task from the driver." : "This agent has its own terminal.";
      return;
    }
    shell = new RoomTerminal(room, session, back, id => openCloseMenu(id ? "agent" : "room", undefined, id));
    if (sendEscape) shell.input(Buffer.from([7, 7]));
  }
  function openCloseMenu(action: Action = "room", room = view.rooms[view.room], id = agentsIn(room)[view.unit]?.id) {
    if (!room) {
      view.note = "No open rooms to close.";
      return render();
    }
    const terminal = shell;
    let rooms = view.rooms;
    if (terminal) {
      // Only the attached room is refreshed while inside a terminal. Include
      // changes to the other rooms before showing the project and all scopes.
      try {
        rooms = listWorkspaces(root).filter(r => !r.closed).map(readRoom);
      } catch (error) {
        view.note = String(error);
        return back();
      }
    }
    const request = closeRequest(action, room, id, rooms, terminal);
    if (!request) {
      view.note = CHANGED;
      return terminal ? back() : render();
    }
    if (terminal) {
      terminal.dispose();
      shell = undefined;
      last = "";
      write(enter);
    }
    view.confirmation = request;
    render();
  }
  function pin(room: RoomView, agent: Agent) {
    const pinned = room.pinned?.has(agent.id);
    return editSeat(room, agent.stopped ?? sessionOf(room, agent)!, seat => {
      if (pinned) delete seat.safe;
      else seat.safe = true;
      return seat;
    });
  }
  async function start(room: RoomView, seat: Seat) {
    const started = await startClients(root, await reopenWorkspace(root, room), [], { instructions, only: seat });
    if (!started.length) throw new Error(CHANGED);
  }
  async function applyAgent({ action, room, agent }: CloseRequest & { agent: Agent }) {
    const name = room.labels?.get(agent.id) ?? agent.id;
    if (action === "remove") {
      await editSeat(room, agent.stopped!, (seat, team) => { team.splice(team.indexOf(seat), 1); });
      return `${name} left the room.`;
    }
    const seat = action === "agent" ? undefined : await pin(room, agent);
    if (action === "later") return `${name} starts with the new permissions next time.`;
    await stopAgent(room, sessionOf(room, agent)!);
    if (!seat) return `${name} stopped. Press Enter to start it again.`;
    await start(room, seat);
    return `${name} restarted.`;
  }
  async function applyClose(request: CloseRequest) {
    const { action, agent, terminal } = request;
    busy = true;
    request.stopping = true;
    input = undefined;
    view.help = false;
    render();
    let failed = false;
    try {
      if (action === "agent" || action === "remove" || action === "restart" || action === "later") {
        view.note = await applyAgent({ ...request, agent: agent! });
      } else {
        await closeRooms(root, selectedRooms(request), action);
        const project = basename(request.room.project);
        view.note = {
          forget: "Room forgotten.",
          room: `Room ${request.room.name} in ${project} closed.`,
          project: `Project ${project} closed.`,
          all: "All selected rooms closed.",
        }[action];
      }
    } catch (error) {
      failed = true;
      view.note = String(error);
    } finally {
      busy = false;
      view.confirmation = undefined;
      // Stopping a teammate leaves the operator in the terminal they were in.
      if (!failed && action === "agent" && terminal && terminal.selected !== agent?.id) {
        view.note = "";
        shell = terminal;
        terminal.reconnect(false);
      }
      refresh();
    }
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
    view.unit = Math.max(0, agentsIn(room).findIndex(u => u.id === room.driver));
    view.warnings = [];
    view.note = "";
    lastCheck = 0;
    refresh();
  }
  function commands(key: string) {
    const room = view.rooms[view.room];
    const members = agentsIn(room);
    const unit = members[view.unit];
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
    if (key === "c") return openCloseMenu();
    if (!room) return;
    if (key === "\x1b[3~") return openCloseMenu("forget");
    if (key === "\x1b[D" || key === "\x1b[C" || key === "\t") {
      const n = view.rooms.length;
      selectRoom((view.room + (key === "\x1b[D" ? -1 : 1) + n) % n);
    }
    if ((key === "\x1b[A" || key === "\x1b[B") && unit) {
      view.unit = (view.unit + (key === "\x1b[A" ? -1 : 1) + members.length) % members.length;
    }
    if ((key === "\r" || key === "\x07") && unit && !unit.stopped) open(room, unit, key === "\x07");
    if (key === "\r" && unit?.stopped && room.units.length) {
      busy = true;
      view.note = `Starting ${unit.id}…`;
      start(room, unit.stopped).then(() => { view.note = ""; }, error => { view.note = String(error); }).finally(() => {
        busy = false;
        refresh();
        const current = view.rooms[view.room];
        const started = !view.note && !done && current?.dir === room.dir && current.units.find(u => u.id === unit.id);
        if (started) open(current, started);
      });
      return;
    }
    if (key === "r") ask(`Rename room ${room.name}`, async name => {
      await renameRoom(root, room, name);
      lastCheck = 0;
    });
    if (key === "g") ask("New objective, clears assignments and mail", text => updateTeam(room, store => store.setGoal(text)));
    if (key === "d" && unit && !unit.stopped) ask(`Make ${unit.id} driver? Type yes`, async answer => {
      if (answer === "yes") await updateTeam(room, store => store.setDriver(unit.id));
    });
    if (key === "+") ask("Agent command", async command => {
      const active = await reopenWorkspace(root, room);
      await startClients(root, active, [command], { instructions, add: true });
    });
    if (key === "l" && unit) {
      const session = room.sessions.find(s => s.id === unit.id);
      if (unit.stopped) view.note = "Start this agent to label it.";
      else if (!session) view.note = "Use abg run --name to name an agent in a separate terminal.";
      else input = {
        label: `Label for ${unit.id} (blank clears)`,
        value: room.labels?.get(unit.id) ?? "",
        allowEmpty: true,
        submit: value => labelSeat(room, session, value),
      };
    }
    if (key === "\r" && !room.units.length) {
      // Read the seats again. An invalid lineup must stop here with its error.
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
      if (unit.stopped) return openCloseMenu("remove");
      if (!room.sessions.some(s => s.id === unit.id)) view.note = "Stop this agent in its own terminal.";
      else openCloseMenu("agent");
    }
    if (key === "p" && unit) {
      const session = sessionOf(room, unit);
      if (!BUILTINS.includes(unit.client)) view.note = "Permissions of this client are up to its own settings.";
      else if (session) openCloseMenu("restart");
      else if (!unit.stopped) view.note = "Start this agent again in its own terminal to change its permissions.";
      else {
        const limited = !room.pinned?.has(unit.id);
        busy = true;
        pin(room, unit).then(() => {
          view.note = limited ? `${unit.id} always starts with its client's own permissions.` : `${unit.id} starts with the permissions that you start the room with.`;
        }, error => { view.note = String(error); }).finally(() => { busy = false; refresh(); });
      }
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
    /** The last click, for a double click. */
    let pressed = { at: 0, on: "" };
    function handleKey(key: string) {
      if (!key || busy || shell || done) return;
      pressed.on = "";
      const request = view.confirmation;
      if (request) {
        if (key === "\x1b" || key === "\x11" || key === "\x03") {
          view.confirmation = undefined;
          shell = request.terminal;
          if (shell) shell.reconnect(key === "\x11");
          else refresh();
        } else if (key === "\r" && stdout.columns >= 45 && stdout.rows >= 12) {
          void applyClose(request);
        } else if ((key === "\x1b[A" || key === "\x1b[B")) {
          const options = choices(request);
          request.action = options[options.indexOf(request.action) + (key === "\x1b[A" ? -1 : 1)] ?? request.action;
          render();
        }
        return;
      }
      if (key === "\x11") return openCloseMenu();
      if (key === "\x03" || (!input && key.toLowerCase() === "q")) return quit();
      if (!input) commands(key.length === 1 ? key.toLowerCase() : key);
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
      const over = (t: DashboardTarget) => t.y === y && x >= t.x && x < t.x + t.width;
      if ((button === 64 || button === 65) && !input && !view.help && !view.confirmation) {
        // The terminal view doesn't scroll. Don't swap it for another agent's.
        if (targets.some(t => "key" in t && t.key === "\r" && over(t))) return;
        const overRooms = targets.some(t => "room" in t && x < t.x + t.width);
        return handleKey(overRooms ? (button === 64 ? "\x1b[D" : "\x1b[C") : (button === 64 ? "\x1b[A" : "\x1b[B"));
      }
      if (button !== 0) return;
      const before = pressed;
      pressed = { at: 0, on: "" };
      const hit = targets.find(over);
      if (!hit) return;
      if ("key" in hit) return handleKey(hit.key);
      if ("scope" in hit) {
        if (view.confirmation) view.confirmation.action = hit.scope;
        return render();
      }
      if ("close" in hit && hit.close === "agent") {
        view.unit = hit.index;
        return handleKey("x");
      }
      if ("close" in hit) {
        const selected = view.rooms[view.room];
        const clicked = view.rooms[hit.index];
        return openCloseMenu(hit.close, clicked.project === selected.project ? selected : clicked);
      }
      if ("room" in hit) selectRoom(hit.room);
      else {
        view.unit = hit.unit;
        view.note = "";
      }
      // A second press on the same room or agent means Enter. The list can
      // change in between, so compare what Enter would open, not where it is.
      const room = view.rooms[view.room];
      const agent = agentsIn(room)[view.unit];
      const on = ["room" in hit, room.dir, room.registeredAt, agent?.id,
        sessionOf(room, agent)?.socket ?? (agent?.stopped && "stopped " + agent.stopped.chatKey)].join(" ");
      if (before.on === on && performance.now() - before.at < 400) return handleKey("\r");
      pressed = { at: performance.now(), on };
      render();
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
