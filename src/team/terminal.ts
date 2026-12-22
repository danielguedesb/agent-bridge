import { createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { atomicWriteJson } from "../atomic-json";
import { launchAccess } from "../cli/max-permissions";
import { watchActivity, watchDialogs } from "./activity";
import { assignmentPrompt, BUILTINS, clientArgs, clientEnv, kickoff, type Room } from "./clients";
import { codexReset, interactiveArgs, recoverConversation, type Conversation } from "./conversations";
import { watchInbox } from "./inbox-wake";
import { isConversationId, TeamStore } from "./store";
import { historyEnd, recent, scrollback, trackDisplayModes } from "./pane";
import type { Launch, Session } from "./sessions";

/** The end of what a client shows, as plain text for the dashboard. Reading it
 * changes nothing for the client, its size or the operator who has it open. */
function lastLines(screen: Terminal, count: number) {
  const buffer = screen.buffer.active;
  const lines: string[] = [];
  for (let y = buffer.length - 1; y >= 0 && lines.length < Math.min(count || 0, 200); y--) {
    const line = buffer.getLine(y)?.translateToString(true) ?? "";
    if (line || lines.length) lines.push(line);
  }
  return lines.reverse();
}

// xterm processes writes in order, asynchronously. Output arriving after this
// barrier is not part of the snapshot, even if its callback hasn't run yet.
export function attachOutput(screen: Terminal, socket: Duplex, snapshot: () => string | undefined) {
  const pending: Buffer[] = [];
  let queued = 0;
  let live = false;
  screen.write("", () => {
    if (socket.destroyed) return;
    const frame = snapshot();
    if (frame === undefined) return;
    // A whole history can exceed the limit below by itself. Output waits
    // behind it until the viewer has taken it, and only that wait counts.
    socket.write(frame, () => {
      if (socket.destroyed || socket.writableEnded) return;
      for (const chunk of pending) socket.write(chunk);
      pending.length = 0;
      queued = 0;
      live = true;
    });
    socket.resume();
  });
  return (chunk: Buffer) => {
    if (socket.destroyed || socket.writableEnded) return;
    if ((live ? socket.writableLength : queued) + chunk.length > 4 * 1024 * 1024) socket.destroy();
    else if (live) socket.write(chunk);
    else {
      pending.push(chunk);
      queued += chunk.length;
    }
  };
}

// Both a PTY leader and a detached background turn own a separate process
// group. A helper can outlive its parent even after closing its stdio.
async function stopClient(proc: Bun.Subprocess) {
  const { pid } = proc;
  if (pid <= 1) return;
  const signalGroup = (signal: NodeJS.Signals | 0) => {
    try { process.kill(-pid, signal); return true; } catch { return false; }
  };
  const group = signalGroup("SIGTERM");
  if (!group && proc.exitCode === null) proc.kill("SIGTERM");
  const deadline = Date.now() + 3000;
  while (group ? signalGroup(0) : proc.exitCode === null && !proc.signalCode) {
    if (Date.now() >= deadline) {
      if (group) signalGroup("SIGKILL");
      else proc.kill("SIGKILL");
      break;
    }
    await Bun.sleep(40);
  }
  await proc.exited;
}

// One process owns the PTY and its screen between dashboard connections.
// No transcript or keyboard input is persisted. An attached terminal gets
// a screen snapshot followed by the raw native byte stream.
function interactive(spec: Launch, room: Room, finish: () => void, chat: Conversation,
                     store: TeamStore, session: string, assigned = false) {
  const { client, path } = spec;
  const size = spec.size ?? { cols: 120, rows: 36 };
  const screen = new Terminal({ ...size, allowProposedApi: true, scrollback });
  const display = trackDisplayModes(screen);
  const snapshot = new SerializeAddon();
  screen.loadAddon(snapshot);
  let viewer: Socket | undefined;
  let forward: ReturnType<typeof attachOutput> | undefined;
  const prompt = assigned
    ? assignmentPrompt(client)
    : spec.kickoff ? kickoff(client, spec.kickoff === "driver") : undefined;
  const activity = watchActivity(state => store.setState(session, state));
  watchDialogs(client, screen, activity.ask);
  const unread = () => store.unread(session);
  // A launch prompt already covers the mail that is waiting now.
  const launched = prompt ? unread() : undefined;
  const proc = Bun.spawn([path, ...interactiveArgs(client, spec.args, chat, prompt, room)], {
    cwd: spec.cwd, env: room.env,
    terminal: {
      cols: screen.cols, rows: screen.rows, name: "xterm-256color",
      data(_, bytes) {
        const chunk = Buffer.from(bytes);
        activity.output();
        screen.write(chunk);
        forward?.(chunk);
      },
    },
  });
  // A metadata write failure must not strand an already-running process.
  try { chat.started?.(proc.pid); } catch { /* The original chat link still applies. */ }
  const tty = proc.terminal!;
  const wake = BUILTINS.includes(client)
    ? watchInbox(client, screen, unread, bytes => { if (!tty.closed) tty.write(bytes); },
      { launched, report: state => store.setWake(session, state) })
    : undefined;
  let stopping = false;
  screen.onData(reply => { if (!viewer && !tty.closed) tty.write(reply); });
  void proc.exited.then(() => {
    activity.stop();
    wake?.stop();
    viewer?.end();
    tty.close();
    screen.dispose();
    if (!stopping) finish();
  });
  return {
    stop() {
      stopping = true;
      activity.stop();
      wake?.stop();
      void stopClient(proc).then(finish);
    },
    connect(socket: Socket, op: string, width: number, height: number, detail?: string, depth?: string) {
      if (op === "inbox" && wake) {
        if (detail !== "turn") activity.done();
        return wake.listen(socket, detail === "turn");
      }
      if (op === "ask") activity.ask(true);
      if (op === "peek") return socket.end(lastLines(screen, width).join("\n"));
      if (op !== "open" && op !== "resize") return socket.end();
      if ((screen.cols !== width || screen.rows !== height)
        && Number.isInteger(width) && width > 1 && width < 1000 && Number.isInteger(height) && height > 1 && height < 500) {
        wake?.input();
        screen.resize(width, height);
        tty.resize(width, height);
      }
      if (op === "resize") return socket.end();
      // The view that this one replaces has no use for what it has not read.
      viewer?.destroy();
      viewer = socket;
      forward = attachOutput(screen, socket, () => {
        if (tty.closed || viewer !== socket) return;
        // Only a viewer that keeps its own scrollback asks for history. One
        // that names a depth also learns how many older lines there are.
        const asked = Number(depth);
        const lines = detail !== "history" ? 0 : asked > 0 ? Math.min(Math.trunc(asked), scrollback) : recent;
        return snapshot.serialize({ scrollback: lines })
          + (display.cursorVisible ? "" : "\x1b[?25l")
          + (display.sgrMouse ? "\x1b[?1006h" : "")
          + (depth === undefined ? "" : historyEnd(Math.max(0, screen.buffer.normal.baseY - lines)));
      });
      socket.on("data", (data: Buffer) => {
        if (viewer !== socket || tty.closed) return;
        wake?.input();
        activity.input(data);
        tty.write(data);
      });
      socket.once("close", () => {
        if (viewer === socket) {
          viewer = undefined;
          forward = undefined;
        }
      });
    },
  };
}

// The first assignment can use a native launch prompt. After launch the
// terminal owner watches this same session for follow-ups.
function onFirstUse(spec: Launch, room: Room, finish: () => void, chat: Conversation, store: TeamStore, session: string) {
  let running: ReturnType<typeof interactive> | undefined;
  store.setState(session, "not started", true);
  const start = (open: boolean) => {
    if (running) return running;
    const assigned = store.hasPendingWork(session);
    if (!open && !assigned) return;
    clearInterval(timer);
    running = interactive(spec, room, finish, chat, store, session, assigned);
    return running;
  };
  const timer = setInterval(() => {
    try { start(false); } catch { clearInterval(timer); finish(); }
  }, 400);
  return {
    stop() {
      clearInterval(timer);
      if (running) running.stop();
      else finish();
    },
    connect(socket: Socket, op: string, width: number, height: number, detail?: string, depth?: string) {
      if (op !== "open" && !running) return socket.end();
      try { start(true)!.connect(socket, op, width, height, detail, depth); }
      catch { clearInterval(timer); socket.end(); finish(); }
    },
  };
}

// A background worker runs one native, noninteractive turn at a time. Never
// type peer text into a prompt, or guess a conversation from --last/--continue.
function background(spec: Launch, room: Room, finish: () => void, chat: Conversation,
                    store: TeamStore, session: string) {
  const { client, path } = spec;
  let stopping = false;
  let active: Bun.Subprocess | undefined;
  let previous = 0;
  let conversation = chat.resume;
  const nativeArgs = clientArgs(client, [...(chat.reset ?? []), ...spec.args], undefined, undefined, room);
  store.setState(session, "idle", true);
  const tick = async () => {
    if (stopping || active) return;
    const message = store.latestMessageId(session);
    if (!message || message <= previous) return;
    previous = message;
    const prompt = kickoff(client, false) + " Send findings to the driver and answers to whoever asked via the team channel before finishing.";
    const args = [...nativeArgs];
    let candidate: string | undefined;
    if (client === "claude") {
      const id = conversation ?? randomUUID();
      args.push("-p", prompt, conversation ? "--resume" : "--session-id", id);
      candidate = id;
    } else if (client === "codex") {
      args.push("exec", ...(conversation ? ["resume", conversation] : []), "--json", prompt);
    } else {
      args.push("--no-server", "-p", prompt, "--output-format", "stream-json",
        ...(conversation ? ["--conversation", conversation] : []));
    }
    const proc = Bun.spawn([path, ...args], { cwd: spec.cwd, env: room.env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    active = proc;
    store.setState(session, "working", true);
    // Both streaming clients identify the conversation in the first event.
    // Save it before the turn ends, even if the worker is later interrupted.
    if (candidate && !conversation) chat.remember(candidate);
    let first = client !== "claude" && !conversation;
    let prefix = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      if (!first) continue;
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      if (prefix.length + part.length > 65536) { first = false; continue; }
      prefix += decoder.decode(part, { stream: end < 0 });
      if (end < 0) continue;
      first = false;
      try {
        const event = JSON.parse(prefix);
        const id = client === "codex" ? event.type === "thread.started" && event.thread_id
          : event.event === "init" && event.conversation_id;
        if (isConversationId(id)) candidate = id;
      } catch { /* Missing metadata must not interrupt the turn. */ }
      prefix = "";
      if (candidate) chat.remember(candidate);
    }
    const code = await proc.exited;
    active = undefined;
    if (stopping) return;
    store.setState(session, "idle", true);
    if (candidate && code === 0) conversation = candidate;
    if (code !== 0 || store.latestMessageId(session) === message) {
      store.update(session, code ? `Native turn exited (${code}). Check login and permissions.` : "Inbox still pending. Check client access.");
    }
  };
  const timer = setInterval(() => {
    void tick().catch(() => { clearInterval(timer); if (!stopping) finish(); });
  }, 750);
  return {
    stop() {
      stopping = true;
      clearInterval(timer);
      if (!active) return finish();
      void stopClient(active).then(finish);
    },
    connect(socket: Socket) { socket.end(); },
  };
}

export async function runTerminal() {
  const spec: Launch = JSON.parse(process.env.AGENTBRIDGE_PTY ?? "null");
  if (!spec?.cwd || !spec.dir || !spec.path || !spec.client) throw new Error("Missing terminal launch configuration.");
  const { client } = spec;
  const store = new TeamStore(spec.dir);
  // Bind the requested goal to registration so simultaneous launches can't
  // silently start clients under each other's objective.
  const unit = store.join(client, spec.name, spec.goal);
  const root = mkdtempSync("/tmp/abg-"); // short enough for macOS Unix socket paths, mode 0700
  const record: Session = {
    id: unit.id, pid: process.pid, socket: join(root, "pty"), mode: spec.mode,
    reminders: spec.mode === "terminal" && BUILTINS.includes(client),
  };
  const file = join(spec.dir, "terminals", unit.session + ".json");
  const env = clientEnv(spec.dir, unit);
  symlinkSync(Bun.main, join(root, "abg"));
  env.PATH = root + ":" + process.env.PATH;
  env.PWD = spec.cwd;
  const room = { root, env };
  let finished = false;
  let stopping = false;
  let child: ReturnType<typeof interactive> | ReturnType<typeof background>;
  const waiting = new Set<Socket>();
  const finish = () => {
    if (finished) return;
    finished = true;
    server.close();
    try { store.leave(unit.session); } finally {
      store.close();
      rmSync(file, { force: true });
      rmSync(root, { force: true, recursive: true });
      for (const socket of waiting) socket.end();
      setTimeout(() => process.exit(), 50).unref();
    }
  };
  const stop = () => {
    if (stopping || finished) return;
    stopping = true;
    child?.stop();
  };
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    let header = "";
    function handshake(data: Buffer) {
      const i = data.indexOf(10);
      header += data.subarray(0, i < 0 ? data.length : i).toString();
      if (header.length > 64) return socket.destroy();
      if (i < 0) return;
      socket.pause();
      socket.off("data", handshake);
      if (i + 1 < data.length) socket.unshift(data.subarray(i + 1));
      // "open COLS ROWS [history [LINES]]", "resize COLS ROWS", "peek LINES", "inbox [turn]", "ask" or "stop".
      const [op, cols, rows, option, depth] = header.split(" ");
      if (op === "stop") {
        waiting.add(socket);
        stop();
      } else {
        child.connect(socket, op, Number(cols), Number(rows), option ?? cols, depth);
      }
    }
    socket.on("data", handshake);
  });
  try {
    const id = spec.chatKey && store.bindConversation(unit.session, spec.chatKey, spec.cwd);
    const access = launchAccess(client, spec.args, env);
    store.setAccess(unit.session, access);
    let published = false;
    const chat: Conversation = {
      resume: recoverConversation(client, spec.cwd, id, env, spec.project),
      remember: value => store.rememberConversation(unit.session, client, value),
      started(pid) {
        if (client !== "claude") return;
        record.clientPid = pid;
        if (published) atomicWriteJson(file, record, { mode: 0o600 });
      },
    };
    if (client === "codex" && chat.resume && access !== "full") {
      chat.reset = await codexReset(spec.path, chat.resume, { cwd: spec.cwd, project: spec.project, env });
    }
    if (spec.reopening) record.recovery = chat.resume ? "resume" : "fresh";
    const defer = spec.defer && !chat.resume;
    if (spec.kickoff === "driver") store.claim(unit.session);
    await new Promise<void>((ready, fail) => server.once("error", fail).listen(record.socket, ready));
    // Publish before the client starts. A team server that the client runs
    // from this unit's launch folder looks for the record at once.
    mkdirSync(join(spec.dir, "terminals"), { recursive: true, mode: 0o700 });
    atomicWriteJson(file, record, { mode: 0o600 });
    child = spec.mode === "background"
      ? background(spec, room, finish, chat, store, unit.session)
      : defer ? onFirstUse(spec, room, finish, chat, store, unit.session)
      : interactive(spec, room, finish, chat, store, unit.session);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    // A client that started at once has reported its process ID. Reminders
    // depend on it, so a failed write fails the launch.
    if (record.clientPid) atomicWriteJson(file, record, { mode: 0o600 });
    published = true;
    // A native CLI can reject a flag or fail to start just after exec.
    // Avoid acknowledging a terminal that has already gone away.
    if (spec.mode === "terminal" && !defer) await Bun.sleep(125);
    if (finished) throw new Error(`${client} exited during startup. Check its login and flags with abg run ${client}.`);
    process.stdout.write(JSON.stringify(record) + "\n");
  } catch (error) {
    if (!finished) { stop(); finish(); }
    throw error;
  }
}
