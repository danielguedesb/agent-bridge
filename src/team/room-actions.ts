import { readRegistry } from "../pair-registry";
import { CHANGED, sameAgent, withLineupLock } from "./lineup";
import { checkTerminals, sessions, stopSessions, type Session } from "./sessions";
import { TeamStore } from "./store";
import { checkForget, checkRegistration, forgetWorkspace, setRoomsClosed, type Workspace } from "./workspace";

type Selection = Workspace & { sessions: Session[] };
export type CloseScope = "room" | "project" | "all";

async function agentsToStop(room: Workspace, confirmed?: Session[]) {
  const store = TeamStore.existing(room.dir);
  try {
    if (store) await checkTerminals(store);
    const active = sessions(room.dir);
    // Don't end a replacement or a new arrival the operator never saw.
    if (confirmed && active.some(s => !confirmed.some(c => c.socket === s.socket && c.pid === s.pid))) {
      throw new Error("The room changed. Review the agents and try again.");
    }
    if (confirmed && store?.status().units.some(u => !active.some(s => s.id === u.id))) {
      throw new Error(`Stop external agents in "${room.name}" in their own terminals first.`);
    }
    return active;
  } finally { store?.close(); }
}

/** Stops the agent that the operator confirmed, never one that took its place. */
export function stopAgent(room: Workspace, confirmed: Session) {
  return withLineupLock(room, async () => {
    if (!sessions(room.dir).some(s => sameAgent(s, confirmed))) throw new Error(CHANGED);
    await stopSessions(room.dir, [confirmed]);
  });
}

export function stopRoom(room: Workspace) {
  return withLineupLock(room, async () => stopSessions(room.dir, await agentsToStop(room)));
}

export async function closeRooms(base: string, selected: Selection[], action: CloseScope | "forget" = "room") {
  if (!selected.length || ((action === "room" || action === "forget") && selected.length !== 1)) {
    throw new Error("Select one room.");
  }
  if (action === "project" && selected.some(r => r.project !== selected[0].project)) {
    throw new Error("Select rooms from one project.");
  }
  // Acquire in a consistent order across dashboards. Validate every room
  // before stopping any agent, and never expand the confirmed selection.
  const rooms = [...selected].sort((a, b) => a.dir.localeCompare(b.dir));
  async function lockNext(index: number): Promise<void> {
    if (index < rooms.length) return withLineupLock(rooms[index], () => lockNext(index + 1));
    const { pairs } = readRegistry(base);
    const active: Session[][] = [];
    for (const room of rooms) {
      const { saved } = checkRegistration(base, room, pairs);
      if (action === "forget") checkForget(base, saved);
      active.push(await agentsToStop(room, room.sessions));
    }
    const results = await Promise.allSettled(rooms.map((room, i) => stopSessions(room.dir, active[i])));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    if (action === "forget") await forgetWorkspace(base, rooms[0]);
    else await setRoomsClosed(base, rooms, true);
  }
  await lockNext(0);
}
