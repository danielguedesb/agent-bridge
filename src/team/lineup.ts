import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { atomicWriteJson } from "../atomic-json";
import { withLocalLock } from "../pair-registry";
import { allocateUnitId, isConversationId, type Unit } from "./store";
import type { Workspace } from "./workspace";
import { sessions, type Launch, type Session } from "./sessions";

export interface Seat {
  id: string;
  /** Local display text only. Agents always address each other by id. */
  label?: string;
  command: string;
  mode: Launch["mode"];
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
        || (c.chatKey !== undefined && !isConversationId(c.chatKey))
        || typeof c.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(c.id)
        || (c.mode !== "terminal" && c.mode !== "background"))
      || new Set(data.clients.map((c: Seat) => c.id)).size !== data.clients.length) {
    throw new Error(`Invalid saved team in ${path(room)}`);
  }
  return data.clients;
}

export function saveTeam(room: Workspace, clients: Seat[]) {
  // Persist the lineup only. Permission overrides and session credentials
  // belong to a single launch.
  atomicWriteJson(path(room), { project: room.project, roomId: basename(room.dir), clients }, { mode: 0o600, fsync: true });
}

export function withLineupLock<T>(room: Workspace, fn: () => T | Promise<T>) {
  return withLocalLock(join(room.dir, "lineup.lock"), fn);
}

export function labelSeat(room: Workspace & { units: Unit[] }, selected: Session, value: string) {
  return withLineupLock(room, () => {
    const team = savedTeam(room);
    const seat = team.find(s => s.id === selected.id);
    // The operator may have left this prompt open while another terminal
    // replaced the team. A reused ID must never rename the replacement.
    if (!seat || !sessions(room.dir).some(s => s.id === selected.id && s.socket === selected.socket && s.pid === selected.pid)) {
      throw new Error("That agent changed. Select it again to set a label.");
    }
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
    saveTeam(room, team);
  });
}

// Each occurrence requests one matching client. Consume the matching saved
// slots once, then append only the surplus, preserving order and member IDs.
export function planTeam(saved: Seat[], live: Unit[], requested: string[], opts: {
  add?: boolean; background?: boolean; replace?: boolean;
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
    team.push({ id, command, mode });
  }
  const missing = team.filter(seat => {
    const unit = byId.get(seat.id);
    if (unit && unit.client !== basename(seat.command).replace(/\.exe$/i, "")) {
      throw new Error(`Client ID "${seat.id}" is already occupied by another executable.`);
    }
    return !unit;
  });
  return { team, missing };
}
