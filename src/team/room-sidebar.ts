import { homedir } from "node:os";
import { basename } from "node:path";
import type { RoomView } from "./dashboard";
import type { Seat } from "./lineup";
import type { Unit } from "./store";

// Everything is cool until the operator is needed. Amber asks for them and red
// reports a failure, so nothing else on the screen may use a warm color.
const colors = {
  bg: "20;24;33", pane: "28;33;45", focus: "44;55;78", well: "12;15;21", rule: "62;72;94",
  ink: "222;228;242", muted: "157;168;193", faint: "113;125;152", white: "255;255;255",
  accent: "134;182;255", green: "126;211;163", amber: "255;200;92", red: "255;143;128",
  // Only for the palette of the native clients.
  blue: "143;181;228", violet: "206;169;250",
};

// Render project names, peer-supplied statuses and filenames as plain text.
// ANSI controls in a status must never be able to control the operator's TTY.
export function clean(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}
const graphemes = new Intl.Segmenter();
function fit(value: string, width: number) {
  if (width < 1) return "";
  const text = clean(value);
  let length = Bun.stringWidth(text);
  if (length <= width) return text + " ".repeat(width - length);
  let out = "";
  length = 0;
  // The code points of one emoji don't add up to its width.
  for (const { segment } of graphemes.segment(text)) {
    const next = length + Bun.stringWidth(segment);
    if (next >= width) break;
    out += segment;
    length = next;
  }
  return out + "…" + " ".repeat(width - length - 1);
}

function cell(text: string, width: number, color = colors.ink, background = colors.bg, bold = false) {
  return "\x1b[" + (bold ? 1 : 22) + ";38;2;" + color + ";48;2;" + background + "m" + fit(text, width);
}

export const palette = { ...colors, cell };

/** A live unit, or the saved seat of an agent that is not running. */
export type Agent = Unit & { stopped?: Seat };

/** The rows of the agent list. `view.unit` counts in it. */
export function agentsIn(room?: RoomView): Agent[] {
  return room ? [...room.units, ...room.stopped ?? []] : [];
}

// Shape and word carry the state. Color only repeats it.
const marks: Record<Unit["state"] | "stopped", { glyph: string; color: string; word: string; short?: string }> = {
  asking: { glyph: "▲", color: colors.amber, word: "Needs you" },
  working: { glyph: "●", color: colors.green, word: "Working" },
  idle: { glyph: "○", color: colors.muted, word: "Idle" },
  "not started": { glyph: "◌", color: colors.muted, word: "Not started", short: "Unopened" },
  stopped: { glyph: "·", color: colors.muted, word: "Stopped" },
  "": { glyph: "○", color: colors.muted, word: "" },
};

export function agentMark(agent: Agent) {
  return marks[agent.stopped ? "stopped" : agent.state] ?? marks[""];
}

/** The most urgent state in the room. */
export function roomMark(units: Unit[]) {
  if (!units.length) return marks.stopped;
  return units.some(u => u.state === "asking") ? marks.asking : units.some(u => u.state === "working") ? marks.working : marks.idle;
}

export function agentRole(agent: Unit, driver: string | null) {
  if (agent.id === driver) return { word: "Driver", color: colors.accent };
  return { word: { worker: "Worker", reviewer: "Reviewer", unassigned: "" }[agent.role], color: colors.muted };
}

/** Mail that a busy agent gets later is late, not lost. */
export function undelivered(unit: Unit) {
  return !!unit.wake && !unit.wake.startsWith("waiting");
}

// Keep the warning visible even when the color or full explanation isn't.
export function inboxLabel(unread: number, wake: boolean) {
  const count = unread ? "•" + unread : "";
  return wake ? (count ? count + " !" : "!") : count;
}

/** A path as people write it. In a narrow place the first folders go, because
 * the last ones tell projects apart. The last two only lose characters: for
 * /shop-production/web and /shop-staging/web, the name alone says nothing. */
export function shortPath(path: string, width = Infinity) {
  const home = homedir();
  const full = clean(path === home || path.startsWith(home + "/") ? "~" + path.slice(home.length) : path);
  if (Bun.stringWidth(full) <= width) return full;
  let rest = full;
  while (rest && Bun.stringWidth(rest) >= width) {
    const next = rest.indexOf("/", 1);
    rest = next > 0 && rest.indexOf("/", next + 1) > 0 ? rest.slice(next) : [...rest].slice(1).join("");
  }
  return "…" + rest;
}

export function roomTitle(room: RoomView, width: number, background = colors.bg) {
  const project = basename(room.project);
  const name = Math.min(Bun.stringWidth(room.name), Math.max(1, width - 6));
  const size = Math.min(Bun.stringWidth(project), Math.max(1, width - name - 3));
  return cell(project, size, colors.muted, background) + cell(" / ", 3, colors.muted, background)
    + cell(room.name, width - size - 3, colors.ink, background, true);
}

// The last column is a gutter between the sidebar and the native shell.
export function sidebarWidth(columns: number) {
  return columns < 45 ? 0 : Math.min(22, Math.max(14, Math.floor(columns / 6)));
}

export function roomSidebar(room: RoomView, selected: string, columns: number, rows: number, offset?: number) {
  const { ink, muted, bg, pane, focus, amber, red, well, accent, rule } = palette;
  const clients = new Map<number, string>();
  /** Rows that end in a × and the agent that it stops. */
  const stops = new Map<number, string>();
  const backRows = new Set<number>();
  const width = sidebarWidth(columns) - 1;
  if (width < 1) return { frame: "", clients, stops, backRows, offset: 0 };
  const lines: string[] = [];
  const label = (text = "", color = muted, bold = false) => cell("  " + text, width, color, pane, bold);
  if (rows >= 6) {
    const project = cell(" ← ", 3, accent, pane, true) + cell(basename(room.project), width - 3, muted, pane);
    lines.push(label(), project, label(" / " + room.name, ink, true), label());
    backRows.add(2);
    backRows.add(3);
  }
  const gutter = cell("", 1, muted, pane);
  const listWidth = width - 1;
  // The heading and footer share the list edges, even in narrow windows.
  const caption = (title: string, detail: string) => gutter
    + cell(title, listWidth - detail.length, accent, pane, true)
    + cell(detail, detail.length, muted, pane);
  const footerRows = rows >= 8 ? 3 : rows === 7 ? 2 : 0;
  const headingRows = rows >= 16 ? 2 : 0;
  const bottomPadding = rows >= 20 ? 1 : 0;
  const count = rows - lines.length - headingRows - footerRows - bottomPadding;
  const total = room.units.length;
  // Give each agent a second line for its role while all of them fit, then
  // some air.
  const step = [3, 2].find(n => total * n - (n === 3 ? 1 : 0) <= count) ?? 1;
  const roomy = step > 1;
  const max = Math.max(0, total - count);
  const active = room.units.findIndex(u => u.id === selected);
  const start = Math.max(0, Math.min(max, offset ?? active - count + 1));
  if (headingRows) {
    const range = `${start + 1}–${start + count}/${total}`;
    const hint = range.length <= listWidth - "Agents ".length ? range : start === 0 ? "↓" : start === max ? "↑" : "↕";
    // The lower five eighths of this row start the list background.
    lines.push(caption("Agents", max ? hint : ""), gutter + cell("▅".repeat(listWidth), listWidth, bg, pane));
  }
  const empty = gutter + cell("", listWidth, muted, bg);
  const live = new Set(room.sessions.filter(s => s.mode === "terminal").map(s => s.id));
  for (const [index, unit] of room.units.slice(start, start + count).entries()) {
    if (step > 2 && index) lines.push(empty);
    const current = unit.id === selected;
    const background = current ? focus : bg;
    const color = current || live.has(unit.id) ? ink : muted;
    const { glyph, color: tint, word, short = word } = agentMark(unit);
    const inbox = inboxLabel(unit.unread, !!unit.wake);
    // The right gutter already separates the badge from the terminal.
    const badge = inbox ? cell(" " + inbox, inbox.length + 1, undelivered(unit) ? red : ink, background, !!unit.wake) : "";
    const badgeSize = inbox ? inbox.length + 1 : 0;
    const bar = cell(current ? "▌" : "", 1, accent, background);
    // A narrow list keeps its room for names. It offers × on the open agent,
    // and a long badge can take the place of × and of the state.
    const free = listWidth - 1 - (roomy ? 0 : badgeSize);
    const mark = free >= 6 ? 2 : 0;
    const stop = live.has(unit.id) && (current || listWidth >= 17) && free >= 8 ? 2 : 0;
    const size = free - mark - stop;
    // Keep the numeric suffix visible for repeated clients with long names.
    const name = room.labels?.get(unit.id) ?? (unit.id.length > size ? "…" + unit.id.slice(1 - size) : unit.id);
    if (stop) stops.set(lines.length + 1, unit.id);
    if (live.has(unit.id)) clients.set(lines.length + 1, unit.id);
    lines.push(gutter + bar + cell(glyph, mark, tint, background, true) + cell(name, size, color, background, current)
      + (roomy ? "" : badge) + (stop ? cell(" ×", 2, muted, background) : ""));
    if (!roomy) continue;
    if (live.has(unit.id)) clients.set(lines.length + 1, unit.id);
    const role = agentRole(unit, room.driver);
    const space = listWidth - 3;
    const detail = role.word && unit.state !== "asking" ? role : { word: word.length > space ? short : word, color: tint };
    // A question to the operator matters more than mail behind it.
    const shown = detail.word.length + badgeSize <= space ? badge : "";
    const rest = listWidth - 1 - (shown ? badgeSize : 0);
    // The same solid amber as in the dashboard, with the word still in line.
    const chip = unit.state === "asking" ? Math.min(rest, detail.word.length + 2) : 0;
    lines.push(gutter + bar + (chip ? cell(" " + detail.word, chip, well, amber, true) : "")
      + cell(chip ? "" : "  " + detail.word, rest - chip, detail.color, background) + shown);
  }
  while (lines.length < rows - footerRows) lines.push(empty);
  if (footerRows) {
    lines.push(gutter + cell("─".repeat(listWidth), listWidth, rule, pane), caption("Rooms", "Ctrl+G"));
    backRows.add(lines.length);
  }
  let frame = "";
  for (const [y, line] of lines.entries()) {
    frame += "\x1b[" + (y + 1) + ";1H" + line + gutter;
  }
  if (footerRows === 3) {
    // Match the half row between the divider and the footer text.
    frame += "\x1b[" + rows + ";1H" + cell("▀".repeat(width + 1), width + 1, pane, bg);
  }
  return { frame: frame + "\x1b[0m", clients, stops, backRows, offset: start };
}
