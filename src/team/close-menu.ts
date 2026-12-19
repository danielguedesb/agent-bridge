import type { DashboardTarget, RoomView } from "./dashboard";
import type { CloseScope } from "./room-actions";
import { palette, roomTitle } from "./room-sidebar";
import type { RoomTerminal } from "./room-terminal";
import { basename } from "node:path";

export const scopes = ["room", "project", "all"] as const;

export interface CloseRequest {
  action: CloseScope | "forget";
  room: RoomView;
  /** Freeze the open rooms and their agents for the whole confirmation. */
  rooms: RoomView[];
  terminal?: RoomTerminal;
  stopping?: boolean;
}

export function selectedRooms({ action, room, rooms }: CloseRequest) {
  if (action === "all") return rooms;
  if (action === "project") return rooms.filter(r => r.project === room.project);
  return [room];
}

function count(n: number, name: string) {
  return n + " " + name + (n === 1 ? "" : "s");
}

export function renderCloseMenu(request: CloseRequest, width: number, height: number, targets: DashboardTarget[]) {
  const { cell, accent, ink, muted, amber, pane, focus, bg } = palette;
  const { room, rooms, action, stopping } = request;
  const selected = selectedRooms(request);
  const total = selected.reduce((n, r) => n + r.sessions.length, 0);
  const agents = count(total, "managed agent");
  const size = Math.min(72, width - 4);
  const x = Math.floor((width - size) / 2) + 1;
  const top = Math.floor((height - 9) / 2) + 1;
  const row = (i: number, value: string) => "\x1b[" + (top + i) + ";" + x + "H" + value;
  const line = (i: number, text: string, color = muted) => row(i, cell(text, size, color));
  const progress = total ? "Stopping " + agents + "…" : "Closing…";
  if (action === "forget") {
    return row(1, roomTitle(room, size)) + line(2, room.project)
      + line(4, stopping ? progress : "Forget room?", accent)
      + line(5, total ? "Stop " + agents + "." : "No running agents.")
      + line(6, "Permanently erase room data and links.", amber)
      + line(7, "Project files and native chats stay.");
  }

  const projectRooms = rooms.filter(r => r.project === room.project).length;
  const projects = new Set(rooms.map(r => r.project)).size;
  const details = {
    room: room.name,
    project: basename(room.project) + " · " + count(projectRooms, "room"),
    all: count(projects, "project") + " · " + count(rooms.length, "room"),
  };
  const labels = { room: "Room", project: "Project", all: "All" };
  let output = row(0, cell("Close…", size - 12, accent, bg, true) + cell("↑ ↓  Choose", 12, muted))
    + line(1, room.project);
  for (const [i, scope] of scopes.entries()) {
    const active = action === scope;
    const background = active ? focus : pane;
    output += row(3 + i, cell((active ? " › " : "   ") + labels[scope], 13, ink, background, active)
      + cell(details[scope], size - 13, active ? ink : muted, background));
    if (!stopping) targets.push({ x, y: top + 3 + i, width: size, scope });
  }
  const impact = (total ? "Stop " + agents + " · " : "") + "Hide " + count(selected.length, "room");
  return output + line(7, stopping ? progress : impact, ink)
    + line(8, "Reopen with abg start --room NAME.");
}
