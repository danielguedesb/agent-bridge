import { basename } from "node:path";
import type { RoomView } from "./dashboard";

const colors = {
  bg: "31;31;34", pane: "39;39;43", focus: "100;37;45", rule: "76;76;84",
  ink: "214;213;241", muted: "167;166;193", accent: "219;134;135", white: "255;255;255",
  amber: "255;212;103", blue: "143;181;228", violet: "206;169;250",
};

// Render project names, peer-supplied statuses and filenames as plain text.
// ANSI controls in a status must never be able to control the operator's TTY.
export function clean(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}
function fit(value: string, width: number) {
  if (width < 1) return "";
  const text = clean(value);
  let length = Bun.stringWidth(text);
  if (length <= width) return text + " ".repeat(width - length);
  let out = "";
  length = 0;
  for (const ch of text) {
    const next = length + Bun.stringWidth(ch);
    if (next >= width) break;
    out += ch;
    length = next;
  }
  return out + "…" + " ".repeat(width - length - 1);
}

function cell(text: string, width: number, color = colors.ink, background = colors.bg, bold = false) {
  return "\x1b[" + (bold ? 1 : 22) + ";38;2;" + color + ";48;2;" + background + "m" + fit(text, width);
}

export const palette = { ...colors, cell };

// Keep the warning visible even when the color or full explanation isn't.
export function inboxLabel(unread: number, wake: boolean) {
  const count = unread ? "•" + unread : "";
  return wake ? (count ? count + " !" : "!") : count;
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
  const { ink, muted, bg, pane, focus, amber, accent, rule } = palette;
  const clients = new Map<number, string>();
  const backRows = new Set<number>();
  const width = sidebarWidth(columns) - 1;
  if (width < 1) return { frame: "", clients, backRows, offset: 0 };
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
  for (const unit of room.units.slice(start, start + count)) {
    const current = unit.id === selected;
    const background = current ? focus : bg;
    const color = current || live.has(unit.id) ? ink : muted;
    const inbox = inboxLabel(unit.unread, !!unit.wake);
    // The right gutter already separates the badge from the terminal.
    const size = listWidth - (inbox ? inbox.length + 1 : 0) - 2;
    // Keep the numeric suffix visible for repeated clients with long names.
    const name = room.labels?.get(unit.id) ?? (unit.id.length > size ? "…" + unit.id.slice(1 - size) : unit.id);
    if (live.has(unit.id)) clients.set(lines.length + 1, unit.id);
    lines.push(gutter + cell(current ? "› " : "  ", 2, color, background, current)
      + cell(name, size, color, background, current)
      + (inbox ? cell(" " + inbox, inbox.length + 1, unit.wake ? accent : amber, background, true) : ""));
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
  return { frame: frame + "\x1b[0m", clients, backRows, offset: start };
}
