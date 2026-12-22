import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { atomicWriteJson } from "../atomic-json";
import { withLocalLock } from "../pair-registry";
import { allocateUnitId, isConversationId, type Unit } from "./store";
import type { Workspace } from "./workspace";
import { BUILTINS } from "./clients";
import { sessions, type Launch, type Session } from "./sessions";

export interface Seat {
  id: string;
  /** Local display text only. Agents always address each other by id. */
  label?: string;
  command: string;
  mode: Launch["mode"];
  /** Always start with the client's own permissions, even when the operator
   * launches with full ones. Full permissions themselves are never saved. */
  safe?: true;
  /** Private, stable across restarts. A replacement gets a new identity. */
  chatKey?: string;
}

export function clientCommand(command: string) {
  return command.includes("/") ? resolve(command) : command;
}

function path(room: Workspace) {
  return join(room.dir, "lineup.json");
}

export function savedTeam(room: Workspace): Seat[] {
  if (!existsSync(path(room))) return [];
  const data = JSON.parse(readFileSync(path(room), "utf8"));
  // Older lineups are stamped with the checkout's original room name.
  const matchesRoom = data?.roomId !== undefined ? data.roomId === basename(room.dir)
    : data?.name === room.name || data?.name === JSON.parse(readFileSync(join(room.dir, "workspace.json"), "utf8")).name;
  if (data?.project !== room.project || !matchesRoom || !Array.isArray(data.clients)
      || data.clients.some((c: Seat) => !c || typeof c.command !== "string" || !c.command.trim()
        || (c.label !== undefined && typeof c.label !== "string")
        || (c.safe !== undefined && c.safe !== true)
        || (c.chatKey !== undefined && !isConversationId(c.chatKey))
        || typeof c.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(c.id)
        || (c.mode !== "terminal" && c.mode !== "background"))
      || new Set(data.clients.map((c: Seat) => c.id)).size !== data.clients.length) {
    throw new Error(`Invalid saved team in ${path(room)}`);
  }
  return data.clients;
}

export function saveTeam(room: Workspace, clients: Seat[]) {
  // Persist the lineup only. Full permissions and session credentials belong
  // to a single launch.
  atomicWriteJson(path(room), { project: room.project, roomId: basename(room.dir), clients }, { mode: 0o600, fsync: true });
}

export function withLineupLock<T>(room: Workspace, fn: () => T | Promise<T>) {
  return withLocalLock(join(room.dir, "lineup.lock"), fn);
}

/** Whether two records describe one agent, not two that used the same ID. */
export function sameAgent(a: Session | Seat | undefined, b: Session | Seat | undefined) {
  if (!a || !b || a.id !== b.id) return false;
  if ("socket" in a && "socket" in b) return a.socket === b.socket && a.pid === b.pid;
  return "command" in a && "command" in b && a.command === b.command && a.chatKey === b.chatKey;
}

export const CHANGED = "That agent changed. Select it again.";

/** Changes one agent's saved seat under the lineup lock. `selected` is the
 * session that the operator saw, or the seat if the agent was stopped. */
export function editSeat<T>(room: Workspace, selected: Session | Seat, change: (seat: Seat, team: Seat[]) => T | Promise<T>) {
  return withLineupLock(room, async () => {
    const team = savedTeam(room);
    const seat = team.find(s => s.id === selected.id);
    const live = sessions(room.dir).find(s => s.id === selected.id);
    // The operator may have left this prompt open while another terminal
    // replaced the team. A reused ID must never pass a choice on.
    if (!seat || !sameAgent(selected, live ?? seat)) throw new Error(CHANGED);
    const result = await change(seat, team);
    saveTeam(room, team);
    return result;
  });
}

export function labelSeat(room: Workspace & { units: Unit[] }, selected: Session, value: string) {
  return editSeat(room, selected, (seat, team) => {
    const label = value.trim().normalize();
    if (label) {
      if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label) || !Bun.stringWidth(label)) {
        throw new Error("Use visible text for an agent label.");
      }
      const key = label.toLowerCase();
      if (key === "all" || room.units.some(u => u.id.toLowerCase() === key)
          || team.some(s => s.id.toLowerCase() === key || (s !== seat && s.label?.toLowerCase() === key))) {
        throw new Error("Choose a label distinct from the room's agent IDs and labels.");
      }
      seat.label = label;
    } else delete seat.label;
  });
}

// Each occurrence requests one matching client. Consume the matching saved
// slots once, then append only the surplus, preserving order and member IDs.
export function planTeam(saved: Seat[], live: Unit[], requested: string[], opts: {
  add?: boolean; background?: boolean; replace?: boolean; safe?: boolean;
  /** Start this saved agent alone. */
  only?: Seat;
}) {
  if (opts.replace && live.length) throw new Error("Stop the room before replacing its lineup.");
  const team = opts.replace ? [] : [...saved];
  const savedIds = new Set(team.map(member => member.id));
  const byId = new Map(live.map(unit => [unit.id, unit]));
  const taken = new Set([...byId.keys(), ...savedIds]);
  const counts = new Map<string, number>();
  for (const seat of team) counts.set(seat.command, (counts.get(seat.command) ?? 0) + 1);
  // A separately launched member can satisfy a request while present, but its
  // executable and command line belong to the operator, outside the lineup.
  for (const unit of live) {
    if (savedIds.has(unit.id)) continue;
    counts.set(unit.client, (counts.get(unit.client) ?? 0) + 1);
  }
  for (const raw of requested) {
    const command = clientCommand(raw);
    const count = counts.get(command) ?? 0;
    if (!opts.add && count) {
      counts.set(command, count - 1);
      continue;
    }
    const id = allocateUnitId(basename(command).replace(/\.exe$/i, ""), taken);
    taken.add(id);
    const mode = opts.background && team.length ? "background" : "terminal";
    team.push({ id, command, mode, ...(opts.safe && BUILTINS.includes(basename(command).replace(/\.exe$/i, "")) ? { safe: true as const } : {}) });
  }
  const { only } = opts;
  if (only && !team.some(seat => sameAgent(seat, only))) throw new Error(CHANGED);
  const missing = team.filter(seat => {
    if (only && seat.id !== only.id) return false;
    // The operator stopped these agents. One more must not bring them back.
    if (opts.add && live.length && savedIds.has(seat.id)) return false;
    const unit = byId.get(seat.id);
    if (unit && unit.client !== basename(seat.command).replace(/\.exe$/i, "")) {
      throw new Error(`Client ID "${seat.id}" is already occupied by another executable.`);
    }
    return !unit;
  });
  return { team, missing };
}
