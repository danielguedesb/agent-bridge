import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { editSeat, planTeam, saveTeam, savedTeam, type Seat } from "../team/lineup";
import type { Unit } from "../team/store";
import type { Workspace } from "../team/workspace";

const seat = (id: string, command = id.replace(/-\d+$/, "")): Seat => ({ id, command, mode: "terminal" });
const unit = (id: string) => ({ id, client: id.replace(/-\d+$/, "") }) as Unit;
const ids = (seats: Seat[]) => seats.map(s => s.id);

describe("planned agents", () => {
  const saved = [seat("claude"), seat("codex"), seat("agy")];

  test("one more agent in a running room does not bring back those that were stopped", () => {
    const plan = planTeam(saved, [unit("claude")], ["codex"], { add: true });
    expect(ids(plan.team)).toEqual(["claude", "codex", "agy", "codex-2"]);
    expect(ids(plan.missing)).toEqual(["codex-2"]);
    // A stopped room still starts as a whole, and so does abg start.
    expect(ids(planTeam(saved, [], ["codex"], { add: true }).missing)).toEqual(["claude", "codex", "agy", "codex-2"]);
    expect(ids(planTeam(saved, [unit("claude")], [], {}).missing)).toEqual(["codex", "agy"]);
  });

  test("a single saved agent can start alone, and not twice", () => {
    expect(ids(planTeam(saved, [unit("claude")], [], { only: seat("agy") }).missing)).toEqual(["agy"]);
    expect(planTeam(saved, [unit("agy")], [], { only: seat("agy") }).missing).toEqual([]);
    expect(ids(planTeam(saved, [], [], { only: seat("agy") }).team)).toEqual(["claude", "codex", "agy"]);
    // Another dashboard removed it, or gave its ID to a new agent.
    const chatKey = "11111111-2222-4333-8444-555555555555";
    expect(() => planTeam(saved, [], [], { only: seat("agy-2") })).toThrow("changed");
    expect(() => planTeam([{ ...seat("agy"), chatKey }], [], [], { only: seat("agy") })).toThrow("changed");
  });

  test("--safe is remembered for the agents that a command creates, and only for clients with such a mode", () => {
    const { team } = planTeam([seat("claude")], [unit("claude")], ["codex", "/bin/sh"], { add: true, safe: true });
    expect(team.map(s => s.safe)).toEqual([undefined, true, undefined]);
  });
});

describe("saved agents", () => {
  let room: Workspace;
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "abg-lineup-"));
    room = { project: "/projects/demo", name: "main", dir, cwd: "/projects/demo", base: null, branch: null, commit: null } as Workspace;
    saveTeam(room, [seat("claude"), { ...seat("codex"), safe: true }]);
  });
  afterEach(() => rmSync(room.dir, { recursive: true, force: true }));

  test("a limit survives a restart, and full access can never be saved", () => {
    expect(savedTeam(room)[1].safe).toBe(true);
    const file = join(room.dir, "lineup.json");
    for (const safe of [false, "0", 1]) {
      writeFileSync(file, JSON.stringify({ project: room.project, roomId: basename(room.dir), clients: [{ ...seat("codex"), safe }] }));
      expect(() => savedTeam(room)).toThrow("Invalid saved team");
    }
  });

  test("a change applies to the agent that the operator saw, or to none", async () => {
    await editSeat(room, seat("codex"), s => { delete s.safe; });
    expect(savedTeam(room)[1].safe).toBeUndefined();
    const before = readFileSync(join(room.dir, "lineup.json"), "utf8");
    const gone = { id: "claude", pid: process.pid, socket: "/tmp/abg-gone/pty", mode: "terminal" as const };
    await expect(editSeat(room, gone, s => { s.safe = true; })).rejects.toThrow("changed");
    await expect(editSeat(room, seat("agy"), s => { s.safe = true; })).rejects.toThrow("changed");
    // The same ID with another command or another private chat is not the agent on the screen.
    for (const other of [seat("codex", "/opt/codex"), { ...seat("codex"), chatKey: "11111111-2222-4333-8444-555555555555" }]) {
      await expect(editSeat(room, other, (s, team) => { team.splice(team.indexOf(s), 1); })).rejects.toThrow("changed");
    }
    expect(readFileSync(join(room.dir, "lineup.json"), "utf8")).toBe(before);
    await editSeat(room, seat("claude"), (s, team) => { team.splice(team.indexOf(s), 1); });
    expect(savedTeam(room).map(s => s.id)).toEqual(["codex"]);
  });
});
