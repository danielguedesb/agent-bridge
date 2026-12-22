import type { DashboardTarget, RoomView } from "./dashboard";
import { sameAgent } from "./lineup";
import type { CloseScope } from "./room-actions";
import { agentsIn, palette, roomTitle, shortPath, type Agent } from "./room-sidebar";
import type { RoomTerminal } from "./room-terminal";
import { basename } from "node:path";

export type Action = CloseScope | "forget" | "agent" | "remove" | "restart" | "later";

export interface CloseRequest {
  action: Action;
  room: RoomView;
  /** Freeze the open rooms and their agents for the whole confirmation. */
  rooms: RoomView[];
  /** The agent that the operator selected. */
  agent?: Agent;
  terminal?: RoomTerminal;
  stopping?: boolean;
}

/** Opens the question on the current rooms. A choice made on an older picture
 * must not fall on another agent, or on the whole room, so it can fail. */
export function closeRequest(action: Action, shown: RoomView, id: string | undefined, rooms: RoomView[], terminal?: RoomTerminal): CloseRequest | undefined {
  const room = rooms.find(r => r.dir === shown.dir && r.registeredAt === shown.registeredAt);
  if (!room) return;
  const session = (r: RoomView) => r.sessions.find(s => s.id === id);
  if (action === "agent" && !sameAgent(session(shown), session(room))) return;
  return { action, room, rooms, agent: agentsIn(room).find(u => u.id === id), terminal };
}

/** The actions that share a menu with this one, in the order shown. */
export function choices({ action, room, agent }: CloseRequest): Action[] {
  if (action === "restart" || action === "later") return ["restart", "later"];
  if (action === "forget" || action === "remove") return [action];
  const managed = agent && room.sessions.some(s => s.id === agent.id);
  return [...(managed ? ["agent" as const] : []), "room", "project", "all"];
}

export function selectedRooms({ action, room, rooms }: CloseRequest) {
  if (action === "all") return rooms;
  if (action === "project") return rooms.filter(r => r.project === room.project);
  return [room];
}

function count(n: number, name: string) {
  return n + " " + name + (n === 1 ? "" : "s");
}

/** What a stopped session takes with it. */
function losses(agent: Agent, driver: string | null) {
  const lost = [
    agent.task && "its assignment", agent.unread && count(agent.unread, "unread message"),
    agent.id === driver && "the driver role",
  ].filter(Boolean);
  return lost.length ? "Drops " + lost.join(", ").replace(/, ([^,]*)$/, " and $1") + "." : "It has no assignment and no unread mail.";
}

// One panel for every question. Its title says what Enter does. It covers the
// whole window unless the caller has drawn a dashboard behind it.
export function renderCloseMenu(request: CloseRequest, width: number, height: number, targets: DashboardTarget[], over = false) {
  const { cell, accent, ink, muted, red, white, pane, focus } = palette;
  const { room, rooms, action, agent, stopping } = request;
  const options = choices(request);
  const selected = selectedRooms(request);
  const total = selected.reduce((n, r) => n + r.sessions.length, 0);
  const agents = count(total, "agent");
  const pad = width >= 60 ? 3 : 2;
  const size = Math.min(76, width);
  const inner = size - 2 * pad;
  const lines: string[] = [];
  const line = (text = "", color = muted, bold = false) => {
    lines.push(cell("", pad, ink, pane) + cell(text, inner, color, pane, bold) + cell("", pad, ink, pane));
  };
  const heading = () => lines.push(cell("", pad, ink, pane) + roomTitle(room, inner, pane) + cell("", pad, ink, pane));
  const progress = total ? "Stopping " + agents + "…" : "Closing…";
  const name = agent ? room.labels?.get(agent.id) ?? agent.id : "";
  let first = -1;
  if (action === "forget") {
    heading();
    line(shortPath(room.project, inner));
    line();
    line(stopping ? progress : `Forget room ${room.name}?`, white, true);
    line(total ? "Stops " + agents + "." : "No running agents.");
    line("Permanently erases room data and links.", red);
    line("Project files and native chats stay.");
  } else if (action === "remove") {
    heading();
    line();
    line(stopping ? "Removing…" : `Remove ${name} from the room?`, white, true);
    line("It no longer starts with the room.");
    line("Project files and its native chat stay.");
  } else {
    const projectRooms = rooms.filter(r => r.project === room.project).length;
    const projects = new Set(rooms.map(r => r.project)).size;
    const text: Partial<Record<Action, [string, string]>> = {
      agent: ["Agent", name],
      room: ["Room", room.name],
      project: ["Project", basename(room.project) + ", " + count(projectRooms, "room")],
      all: ["All", count(projects, "project") + ", " + count(rooms.length, "room")],
      restart: ["Restart now", "Reopens its chat if one is saved"],
      later: ["Later", "When it next starts"],
    };
    const access = action === "restart" || action === "later";
    const pinned = !!agent && !!room.pinned?.has(agent.id);
    const title: Partial<Record<Action, string>> = {
      agent: `Stop ${name}?`, room: `Close room ${room.name}?`,
      project: `Close project ${basename(room.project)}?`, all: "Close all rooms?",
    };
    line(title[action] ?? (pinned ? `Lift the limit on ${name}?` : `Limit ${name} to its own permissions?`), white, true);
    line(!access ? shortPath(room.project, inner)
      : !pinned ? "AgentBridge won't ask for full access, even with AGENTBRIDGE_SAFE=0."
      : process.env.AGENTBRIDGE_SAFE === "0" ? "It starts with full access, because of AGENTBRIDGE_SAFE=0."
      : "Full access also needs AGENTBRIDGE_SAFE=0 here.");
    line();
    first = lines.length;
    const column = access ? 14 : 10;
    for (const option of options) {
      const active = action === option;
      const background = active ? focus : pane;
      const [label, detail] = text[option]!;
      lines.push(cell(active ? "▌" : "", pad, accent, background) + cell(label, column, ink, background, active)
        + cell(detail, size - pad - column, active ? ink : muted, background));
    }
    line();
    const alone = action === "agent" || access;
    line(stopping ? (alone ? "Stopping " + name + "…" : progress)
      : action === "later" ? "It keeps running as it is until then."
      : alone ? losses(agent!, room.driver)
      : (total ? `Stops ${agents} and hides ` : "Hides ") + count(selected.length, "room") + ".", ink);
    if (!access) line(alone ? "Start it again with Enter in the dashboard." : "Reopen with abg start --room NAME.");
  }
  if (lines.length + 2 <= height) {
    lines.unshift(cell("", size, ink, pane));
    lines.push(cell("", size, ink, pane));
    first++;
  }
  const top = Math.max(0, Math.floor((height - lines.length) / 2));
  const x = Math.floor((width - size) / 2);
  if (first > 0 && !stopping) {
    for (const [i, scope] of options.entries()) targets.push({ x: x + 1, y: top + first + i + 1, width: size, scope });
  }
  let frame = "";
  for (let y = 0; y < height; y++) {
    const panel = lines[y - top];
    if (over) frame += panel ? "\x1b[" + (y + 1) + ";" + (x + 1) + "H" + panel : "";
    else frame += "\x1b[" + (y + 1) + ";1H" + (panel ? cell("", x) + panel + cell("", width - size - x) : cell("", width));
  }
  return frame;
}
