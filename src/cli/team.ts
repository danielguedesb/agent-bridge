import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { computeBaseDir } from "../pair-resolver";
import { clientArgs, clientEnv, DIR, kickoff, resolveClient, SESSION } from "../team/clients";
import { skillList, skillText } from "../team/skills";
import { TeamStore } from "../team/store";
import { withLineupLock } from "../team/lineup";
import { TeamTools, teamStatus } from "../team/tools";
import { checkRegistration, openWorkspace, plannedTeam, planWorkspace, reopenWorkspace, roomName,
  setRoomsClosed, strayIdentity, type Workspace } from "../team/workspace";
import { mapChildExitCode } from "./claude";
import { prepareRoomInstructions } from "./instructions";

const HELP = `Use one terminal per foreground client. Repeat any client.
  abg run [--room NAME] [--worktree] [--base REF] [--goal TEXT] [--name ID] [--no-instructions] CLIENT [native args...]
  abg run --goal "Fix flaky tests" claude
  abg run claude
  abg run codex
  abg agy
  abg run my-client --model my-model

New rooms use the current directory. Use --worktree for isolation or --base REF to choose a starting commit for the worktree.
Use --no-instructions before CLIENT to skip updating CLAUDE.md and AGENTS.md in the room.

Use --room NAME or --pair NAME before the action to select another room.
  abg team [status]                Show goal, driver, members, work, unread counts and delivery status
  abg team skill [NAME]            List the built-in room skills or read one
  abg team goal TEXT               Set a new shared goal as operator. Clears assignments and mail
  abg team driver ID               Override the driver as operator
  abg team mcp ID [CLIENT]         Connect a standalone stdio MCP client

Inside an 'abg run' client
  abg team mcp                     Serve team tools over stdio
  abg team claim [GOAL]            Claim a vacant driver role for a user request
  abg team goal TEXT               Reword the goal as driver. Keeps assignments and mail
  abg team handoff ID REASON       Propose a successor
  abg team accept                  Accept a driver handoff
  abg team assign ID ROLE TASK [FILES...]
                                   Assign a worker or read-only reviewer
  abg team capabilities [ITEMS...] List the tools, logins and skills that teammates may lack
  abg team update TEXT             Update your status
  abg team send ID|all TEXT        Message a teammate or everyone else
  abg team inbox [SECONDS]         Read up to 20 messages. Optionally wait up to 30s.
                                   Repeat without waiting until it returns [].`;

// Only the prefix belongs to AgentBridge. Preserve native flags and message
// text verbatim, even when they look like AgentBridge options.
function options(args: string[], run: boolean, shortcut = false) {
  let name: string | undefined;
  let goal: string | undefined;
  let pairFlag: string | undefined;
  let base: string | undefined;
  let inPlace = false;
  let worktree = false;
  let instructions = true;
  let i = 0;
  while (args[i]?.startsWith("-")) {
    const arg = args[i++];
    if (arg === "--") break;
    if (arg === "--in-place" && run) { inPlace = true; continue; }
    if (arg === "--worktree" && run) { worktree = true; continue; }
    if (arg === "--no-instructions" && run) { instructions = false; continue; }
    const [flag, ...inline] = arg.split("=");
    // The shortcut has no CLIENT delimiter. Stop at the first native flag.
    if (shortcut && !["--room", "--pair", "--base"].includes(flag)) { i--; break; }
    const value = inline.length ? inline.join("=") : args[i++];
    if (!value?.trim() || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    if (flag === "--room" || flag === "--pair") pairFlag = value;
    else if (run && flag === "--base") base = value;
    else if (run && flag === "--name") name = value;
    else if (run && flag === "--goal") goal = value;
    else throw new Error(`Unknown option ${flag}\n${HELP}`);
  }
  if ((worktree || base) && inPlace) throw new Error("Cannot combine --in-place with --worktree or --base.");
  return { name, goal, pairFlag, base, worktree, inPlace, instructions, rest: args.slice(i) };
}

export function parseRun(args: string[], shortcut?: "agy") {
  const { rest, ...opts } = options(args, true, !!shortcut);
  const [command, ...native] = shortcut ? [shortcut, ...rest] : rest;
  if (!command) throw new Error(HELP);
  return { ...opts, command, native };
}

function manualDir(pairFlag?: string) {
  if (pairFlag === undefined && process.env.AGENTBRIDGE_MANUAL === "1" && process.env.AGENTBRIDGE_STATE_DIR) {
    return resolve(process.env.AGENTBRIDGE_STATE_DIR);
  }
}

function workspaceContext(pairFlag?: string) {
  const root = resolve(computeBaseDir());
  const cwd = process.cwd();
  const name = roomName(root, cwd, pairFlag);
  return { root, cwd, name };
}

async function launchWorkspace(opts: ReturnType<typeof parseRun>) {
  const dir = manualDir(opts.pairFlag);
  if (dir) {
    if (opts.base || opts.worktree) throw new Error("--worktree and --base require a managed workspace.");
    return { dir, cwd: process.cwd(), name: "manual" };
  }
  const { root, cwd, name } = workspaceContext(opts.pairFlag);
  const { selectWorkspace } = await import("./start");
  return selectWorkspace(root, cwd, name, opts, !!process.stdin.isTTY && !!process.stdout.isTTY);
}

// A standalone join must not race a dashboard close or open a database
// in the middle of forgetting a room. Manual state directories have no registry.
async function joinStandalone(room: Workspace | { dir: string }, client: string, name?: string, goal?: string) {
  function connect() {
    const store = new TeamStore(room.dir);
    try { return { store, unit: store.join(client, name, goal) }; }
    catch (error) { store.close(); throw error; }
  }
  if (!("project" in room)) return connect();
  return withLineupLock(room, async () => {
    const root = resolve(computeBaseDir());
    const { closed } = checkRegistration(root, room).entry;
    const { store, unit } = connect();
    try {
      if (closed) await setRoomsClosed(root, [room], false);
      return { store, unit };
    } catch (error) {
      try { store.leave(unit.session); } finally { store.close(); }
      throw error;
    }
  });
}

export async function runUnit(args: string[], shortcut?: "agy") {
  if (!shortcut && (!args.length || args[0] === "--help" || args[0] === "-h")) return console.log(HELP);
  const opts = parseRun(args, shortcut);
  const { path, client } = resolveClient(opts.command);
  const room = await launchWorkspace(opts);
  const { store, unit } = await joinStandalone(room, client, opts.name, opts.goal);
  const { session } = unit;
  let bin: string | undefined;
  try {
    console.error(`[agentbridge] ${unit.id} joined ${room.name} in ${room.cwd}. Run 'abg team' for the roster.`);
    if (client !== "claude" && client !== "codex") {
      console.error("[agentbridge] Use 'abg team --help' in the client shell or configure 'abg team mcp' as a stdio server.");
    }
    const env = clientEnv(room.dir, unit);
    // Shell tools must call the same bridge build even in a source checkout.
    bin = mkdtempSync(join(tmpdir(), "abg-bin-"));
    if (process.platform === "win32") {
      writeFileSync(join(bin, "abg.cmd"), `@"${process.execPath}" "${Bun.main}" %*\r\n`);
    } else {
      symlinkSync(Bun.main, join(bin, "abg"));
    }
    env.PATH = bin + delimiter + (env.PATH ?? "");
    const drive = !!opts.goal && !store.status().driver;
    if (drive) store.claim(session);
    // --safe is consumed by the bridge and does not provide a native prompt.
    const prompt = opts.goal && opts.native.every(arg => arg === "--safe") ? kickoff(client, drive) : undefined;
    const argv = clientArgs(client, opts.native, prompt);
    if (opts.instructions) prepareRoomInstructions(room.cwd);
    const child = spawn(resolve(path), argv, {
      cwd: room.cwd, stdio: "inherit", env,
    });
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, forward);
    try {
      process.exitCode = await new Promise<number>((done, fail) => {
        child.once("error", fail);
        child.once("exit", (code, signal) => done(mapChildExitCode(code, signal)));
      });
    } finally {
      for (const signal of signals) process.off(signal, forward);
    }
  } finally {
    try {
      store.leave(session);
    } finally {
      store.close();
      if (bin) rmSync(bin, { recursive: true, force: true });
    }
  }
}

async function operatorStore(action: string, values: string[], pairFlag?: string): Promise<{ store: TeamStore | null; owner?: string }> {
  let dir = manualDir(pairFlag);
  let room: Workspace | undefined;
  const create = action === "goal" || action === "mcp";
  if (!dir) {
    const { root, cwd, name } = workspaceContext(pairFlag);
    const plan = planWorkspace(root, cwd, name);
    if (create) {
      room = plan.existing ? await reopenWorkspace(root, plan) : await openWorkspace(root, cwd, name);
      if (action === "mcp") {
        const path = relative(realpathSync(room.cwd), realpathSync(cwd));
        if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) {
          throw new Error(`Start this MCP client in the room's workspace at ${room.cwd}.`);
        }
      }
      dir = room.dir;
    } else {
      return { store: plannedTeam(plan) };
    }
  }
  if (action === "mcp") {
    const { store, unit } = await joinStandalone(room ?? { dir }, values[1] ?? "mcp", values[0]);
    return { store, owner: unit.session };
  }
  return { store: create ? new TeamStore(dir) : TeamStore.existing(dir) };
}

async function unitAction(tools: TeamTools, action: string, values: string[]) {
  const [first, second, third, ...files] = values;
  switch (action) {
    case "status": if (!values.length) return tools.call("team_status"); break;
    case "claim": if (values.length <= 1) return tools.call("team_claim", { goal: first }); break;
    case "handoff": if (values.length === 2) return tools.call("team_handoff", { to: first, reason: second }); break;
    case "accept": if (!values.length) return tools.call("team_accept"); break;
    case "capabilities": return tools.call("team_update", { capabilities: values });
    case "goal": if (values.length === 1) return tools.call("team_update", { goal: first }); break;
    case "update": if (values.length === 1) return tools.call("team_update", { status: first }); break;
    case "assign": if (values.length >= 3) return tools.call("team_assign", { to: first, role: second, task: third, files }); break;
    case "send": if (values.length === 2) return tools.call("team_send", { to: first, text: second }); break;
    case "inbox": if (values.length <= 1) return tools.call("team_inbox", { waitSeconds: Number(first ?? 0) }); break;
  }
  throw new Error(HELP);
}

export async function runTeam(args: string[]) {
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") return console.log(HELP);
  const { pairFlag, rest } = options(args, false);
  const [action = "status", ...values] = rest;
  if (action === "skill") {
    // The same text in every room, so it needs neither a room nor a session.
    if (values.length > 1) throw new Error("Usage: abg team skill [NAME]");
    return console.log(values.length ? skillText(values[0])
      : skillList().map(({ name, description }) => `${name}\n  ${description}`).join("\n"));
  }
  const session = process.env[SESSION];
  const inherited = process.env[DIR];
  if (session || inherited) {
    if (!session || !inherited) throw new Error("Incomplete team session. Rejoin with 'abg run'.");
    const stray = strayIdentity(inherited, action === "mcp" ? session : undefined);
    if (stray && action === "mcp") {
      // Answer every tool with the reason. A server that only failed to start
      // would leave the client without one.
      const { serveTeam } = await import("../team/mcp");
      return serveTeam({ call: async () => { throw new Error(stray); } }, () => {}, undefined, stray);
    }
    if (stray) throw new Error(stray);
    if (pairFlag || (action === "mcp" && values.length)) throw new Error("A connected unit can only use its own session.");
    if (action === "driver") throw new Error("Only the operator can override the driver.");
  } else {
    if (action === "mcp" && (values.length < 1 || values.length > 2)) {
      throw new Error("Provide a unit name with 'abg team mcp <id>', or start the client with 'abg run'.");
    }
    if (action === "goal" && (values.length !== 1 || !values[0].trim())) throw new Error("Usage: abg team goal TEXT");
    if (action === "driver" && values.length !== 1) throw new Error("Usage: abg team driver ID");
    if (action === "status" && values.length) throw new Error(HELP);
    if (!["mcp", "goal", "status", "driver"].includes(action)) throw new Error("Start a unit with 'abg run <client>' first.");
  }

  const { store, owner } = inherited ? { store: TeamStore.existing(inherited), owner: undefined }
    : await operatorStore(action, values, pairFlag);
  if (!store) {
    if (session || action !== "status") throw new Error("Team session ended.");
    return console.log(JSON.stringify({ goal: null, driver: null, units: [], handoff: null, lastHandoff: null }));
  }
  let serving = false;
  const close = () => {
    try { if (owner) store.leave(owner); } finally { store.close(); }
  };
  try {
    if (action === "mcp") {
      const { serveTeam } = await import("../team/mcp");
      const tools = new TeamTools(store, owner ?? session!);
      store.status(owner ?? session);
      serving = true;
      return await serveTeam(tools, close, id => {
        if (session) store.rememberConversation(session, "codex", id);
      });
    }
    if (action === "goal" && !session) store.setGoal(values[0]);
    if (action === "driver") store.setDriver(values[0]);
    const result = session ? await unitAction(new TeamTools(store, session), action, values) : await teamStatus(store);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (!serving) close();
  }
}
