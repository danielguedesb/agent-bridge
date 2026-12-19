import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync } from "node:fs";
import { computeBaseDir } from "../pair-resolver";
import { derivePairId } from "../pair-registry";
import { atomicWriteJson } from "../atomic-json";
import { TeamStore } from "../team/store";
import { BUILTINS, resolveClient } from "../team/clients";
import { openWorkspace, plannedTeam, planWorkspace, reopenWorkspace, roomName, type Workspace, type WorkspaceOptions } from "../team/workspace";
import { checkTerminals, launch, sessions, stopSessions, type Session } from "../team/sessions";
import { clientCommand, planTeam, saveTeam, savedTeam, withLineupLock } from "../team/lineup";
import { prepareRoomInstructions } from "./instructions";

const HELP = `abg start [clients...] [options]
abg add [--room name] client [clients...]
abg attach [--room name]

Start in the current directory or reopen a room in its saved location.
Each room remembers its team. Repeat a name to
request more copies. Existing clients count toward the requested lineup.
Use add to always append a new client or attach to only view live sessions.

  --room NAME       Select a room (initially main). --pair also works.
  --goal TEXT       Set an objective. The first client drives a new team.
  --save            Also use these names as the default for new rooms.
  --background      Run clients after the first on demand, on new messages.
  --detach          Leave the clients running without opening the dashboard.
  --worktree        Create an isolated Git worktree for the new room.
  --base REF        Create the worktree from this local Git ref.
  --in-place        Require the current checkout (default for new rooms).
  --no-instructions Skip updating CLAUDE.md and AGENTS.md in the room.
  --plan            Preview the room without creating or launching anything.
  --safe            Keep native permissions even with AGENTBRIDGE_SAFE=0.

  abg start
  abg start agy agy codex
  abg add agy
  abg start --room release --worktree
  abg start --room tests --goal "Fix flaky tests" claude codex
  abg start --room review --base HEAD --background codex claude
  abg attach`;

export function parseStart(args: string[]) {
  const clients: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) { clients.push(arg); continue; }
    const [option, ...inline] = arg.split("=");
    if (["--pair", "--room", "--base", "--goal"].includes(option)) {
      const value = inline.length ? inline.join("=") : args[++i];
      if (!value?.trim() || value.startsWith("--")) throw new Error(`Missing value for ${option}`);
      values.set(option === "--pair" ? "--room" : option, value);
    } else if (["--detach", "--background", "--plan", "--in-place", "--worktree", "--save", "--safe", "--no-instructions"].includes(arg)) {
      flags.add(arg);
    } else throw new Error(`Unknown option: ${arg}\n${HELP}`);
  }
  if (flags.has("--save") && !clients.length) throw new Error("Specify a lineup, e.g. abg start claude codex --save");
  return { clients, flags, name: values.get("--room"), goal: values.get("--goal"),
    base: values.get("--base"), worktree: flags.has("--worktree"), inPlace: flags.has("--in-place") };
}

function lineupPath(root: string, project: string) {
  // Keep the original project-level key so saved lineups survive room renames.
  return join(root, "lineups", derivePairId(project, "default") + ".json");
}

export function lineup(root: string, project: string): string[] {
  const path = lineupPath(root, project);
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved.project !== project || !Array.isArray(saved.clients) ||
        !saved.clients.every((c: unknown) => typeof c === "string" && c)) throw new Error(`Invalid lineup: ${path}`);
    return saved.clients;
  }
  return BUILTINS.filter(command => {
    try { resolveClient(command); return true; } catch { return false; }
  });
}

interface StartOptions {
  goal?: string;
  background?: boolean;
  safe?: boolean;
  instructions?: boolean;
  add?: boolean;
  replace?: boolean;
  defaults?: boolean;
}

export function startClients(room: Workspace, clients: string[], opts: StartOptions = {}) {
  // Re-read both records under a room-specific lock. A simultaneous start
  // should see the first launch's members and never double the team.
  return withLineupLock(room, async () => {
    const store = new TeamStore(room.dir);
    const started: Session[] = [];
    let previousGoal: string | null | undefined;
    try {
      await checkTerminals(store);
      const before = store.status();
      if (!before.units.length) previousGoal = before.goal;
      const saved = savedTeam(room);
      if (opts.goal && before.units.length && opts.goal !== before.goal) {
        throw new Error("This room is active. Change its goal in the dashboard or with 'abg team goal'.");
      }
      // Another start can establish the lineup between preview and lock acquisition.
      const requested = opts.defaults && (saved.length || before.units.length) ? [] : clients;
      const { team, missing } = planTeam(saved, before.units, requested, opts);
      if (!missing.length) return started;
      if (process.platform === "win32") throw new Error("Managed terminals need a POSIX PTY. Use abg run on Windows.");
      const launches = missing.map((seat, i) => {
        const { command, id, mode } = seat;
        const definition = resolveClient(command);
        const builtin = BUILTINS.includes(definition.client);
        const reopening = !opts.replace && saved.some(s => s.id === id);
        if (builtin) seat.chatKey ??= randomUUID();
        if (mode === "background" && !builtin) {
          throw new Error("Background turns require claude, codex or agy. Omit --background for other clients.");
        }
        const kickoff = opts.goal && mode === "terminal" ? (i === 0 && !before.driver ? "driver" as const : "peer" as const) : undefined;
        const peer = i > 0 || before.units.length > 0;
        const defer = peer && !opts.goal && mode === "terminal" && builtin;
        return { ...definition, name: id, chatKey: seat.chatKey, reopening, goal: opts.goal,
          args: opts.safe && builtin ? ["--safe"] : [], mode, kickoff, defer };
      });
      if (!opts.safe && process.env.AGENTBRIDGE_SAFE === "0" && launches.some(c => BUILTINS.includes(c.client))) {
        console.error("[agentbridge] AGENTBRIDGE_SAFE=0 requests full permissions. Use --safe for native permissions.");
      }
      // Register peers before the driver sees the initial objective.
      if (launches[0].kickoff === "driver" && launches.length > 1) launches.push(launches.shift()!);
      if (opts.instructions !== false) prepareRoomInstructions(room.cwd);
      for (const spec of launches) started.push(await launch(room, spec));
      saveTeam(room, team);
      return started;
    } catch (error) {
      await stopSessions(room.dir, started).catch(() => {});
      if (opts.goal && previousGoal !== undefined) store.restoreGoalAfterFailedStart(opts.goal, previousGoal);
      throw error;
    } finally { store.close(); }
  });
}

export async function selectWorkspace(root: string, cwd: string, name: string, opts: WorkspaceOptions, interactive: boolean) {
  if (!opts.worktree && !opts.base) return openWorkspace(root, cwd, name, opts);
  const plan = planWorkspace(root, cwd, name, opts);
  if (!plan.existing && plan.commit && plan.base !== null) {
    console.error(`[agentbridge] ${plan.branch} from ${plan.base} · ${plan.commit.slice(0, 9)}`);
    if (plan.dirty) console.error("Uncommitted changes will stay in your checkout. Omit --worktree and --base to include them.");
    if (interactive && !opts.base && (plan.dirty || plan.sourceBranch !== plan.base)) {
      const input = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = (await input.question(`Enter to use ${plan.base}, type a local ref (e.g. HEAD), or '.' to work in place › `)).trim();
        if (answer) opts = answer === "." ? { inPlace: true } : { base: answer };
      } finally { input.close(); }
    }
  }
  return openWorkspace(root, cwd, name, opts);
}

export function stopRoom(room: Workspace, confirmed?: Session[]) {
  return withLineupLock(room, async () => {
    const store = TeamStore.existing(room.dir);
    if (store) {
      try { await checkTerminals(store); } finally { store.close(); }
    }
    const active = sessions(room.dir);
    // Don't end a replacement or a new arrival the operator never saw.
    if (confirmed && active.some(s => !confirmed.some(c => c.socket === s.socket && c.pid === s.pid))) {
      throw new Error("The room changed. Review the agents and try again.");
    }
    return stopSessions(room.dir, active);
  });
}

export async function runStop(args: string[]) {
  const { name, clients, flags, goal, base } = parseStart(args);
  if (clients.length || flags.size || goal || base) throw new Error("Usage: abg stop [--room name]");
  const root = resolve(computeBaseDir());
  const cwd = process.cwd();
  const room = planWorkspace(root, cwd, roomName(root, cwd, name));
  const count = room.existing ? await stopRoom(room) : 0;
  console.log(`Stopped ${count} managed client(s) in ${room.name}. Workspace preserved.`);
}

export async function runStart(args: string[], attach = false, add = false) {
  if (args.includes("--help") || args.includes("-h")) return console.log(HELP);
  const opts = parseStart(args);
  if (opts.flags.has("--safe")) process.env.AGENTBRIDGE_SAFE = "1";
  if (add && !opts.clients.length) throw new Error("Usage: abg add [--room NAME] CLIENT [CLIENTS...]");
  if (attach && (opts.clients.length || opts.base || opts.goal || [...opts.flags].some(flag => flag !== "--safe"))) throw new Error("Usage: abg attach [--room name]");
  const root = resolve(computeBaseDir());
  const cwd = process.cwd();
  const name = roomName(root, cwd, opts.name);
  const plan = planWorkspace(root, cwd, name, opts);
  const tty = !!process.stdin.isTTY && !!process.stdout.isTTY && !opts.flags.has("--detach");
  if (attach && opts.name && !plan.existing) throw new Error(`No room named "${opts.name}" in this project.`);
  let roomCwd = plan.cwd;
  if (!attach) {
    const existing = plannedTeam(plan);
    const live = existing?.status().units ?? [];
    existing?.close();
    const saved = plan.existing ? savedTeam(plan) : [];
    const defaults = !opts.clients.length && !live.length && !saved.length;
    const clients = defaults ? lineup(root, plan.project) : opts.clients;
    const launchOptions = {
      goal: opts.goal, background: opts.flags.has("--background"), safe: opts.flags.has("--safe"),
      instructions: !opts.flags.has("--no-instructions"), add, defaults,
    };
    const { team, missing } = planTeam(saved, live, clients, launchOptions);
    if (opts.flags.has("--plan")) {
      return console.log(JSON.stringify({ ...plan, clients: team.map(s => s.command), launch: missing.map(s => s.id) }, null, 2));
    }
    if (!team.length && !live.length) throw new Error("No available clients. Install claude, codex or agy, or run 'abg start <executable>'.");
    for (const member of missing) resolveClient(member.command);
    const room = plan.existing ? await reopenWorkspace(root, plan) : await selectWorkspace(root, cwd, name, opts, tty);
    if (room.dir !== plan.dir) throw new Error("Room registration changed. Retry opening the room.");
    roomCwd = room.cwd;
    const started = await startClients(room, clients, launchOptions);
    if (!tty) {
      const fresh = started.filter(s => s.recovery === "fresh").map(s => s.id);
      if (fresh.length) console.error(`[agentbridge] Starting fresh without a saved chat for ${fresh.join(", ")}.`);
    }
    if (opts.flags.has("--save")) atomicWriteJson(lineupPath(root, room.project), {
      project: room.project, clients: opts.clients.map(clientCommand),
    }, { mode: 0o600 });
  }
  if (tty) {
    const { dashboard } = await import("../team/dashboard");
    await dashboard(root, plan.dir, !opts.flags.has("--no-instructions"));
  } else {
    const store = attach ? plannedTeam(plan) : TeamStore.existing(plan.dir);
    try { console.log(JSON.stringify({ room: plan.name, cwd: roomCwd, ...store?.status() }, null, 2)); }
    finally { store?.close(); }
  }
}
