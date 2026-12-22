import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { isProcessAlive } from "../process-lifecycle";
import { spawn } from "node:child_process";
import { sidebarWidth } from "./room-sidebar";
import type { Workspace } from "./workspace";
import type { TeamStore } from "./store";

export type Launch = {
  dir: string;
  cwd: string;
  project?: string;
  path: string;
  client: string;
  args: string[];
  name?: string;
  chatKey?: string;
  reopening?: boolean;
  goal?: string;
  mode: "terminal" | "background";
  kickoff?: "driver" | "peer";
  defer?: boolean;
  size?: { cols: number; rows: number };
};

export type Session = {
  id: string;
  pid: number;
  /** The native foreground process, distinct from the owner of the PTY. */
  clientPid?: number;
  socket: string;
  mode: Launch["mode"];
  /** The owner reminds this client about new mail. */
  reminders?: boolean;
  recovery?: "resume" | "fresh";
};

function terminalRecords(dir: string) {
  const root = join(dir, "terminals");
  let entries: string[];
  try { entries = readdirSync(root); } catch { return []; }
  return entries.flatMap(entry => {
    if (!entry.endsWith(".json")) return [];
    try {
      const session: Session = JSON.parse(readFileSync(join(root, entry), "utf8"));
      if (!isProcessAlive(session.pid) || !/^\/tmp\/abg-[a-zA-Z0-9]+\/pty$/.test(session.socket)) return [];
      return [{ session, key: entry.slice(0, -5), path: join(root, entry) }];
    } catch { return []; }
  });
}

export function sessions(dir: string): Session[] {
  return terminalRecords(dir).map(record => record.session);
}

// A PID can belong to a different process after a reboot. Only retire a
// registration on a definitive missing/refused socket, never on a timeout.
export async function checkTerminals(store: TeamStore) {
  await Promise.all(terminalRecords(store.dir).map(async record => {
    const gone = await new Promise<boolean>(done => {
      const socket = createConnection(record.session.socket);
      socket.setTimeout(500, () => { socket.destroy(); done(false); });
      socket.once("connect", () => { socket.end(); done(false); });
      socket.once("error", (e: NodeJS.ErrnoException) => done(e.code === "ENOENT" || e.code === "ECONNREFUSED"));
    });
    if (gone) {
      store.leave(record.key);
      rmSync(record.path, { force: true });
    }
  }));
}

export function launch(room: Workspace, spec: Omit<Launch, "cwd" | "dir" | "size">): Promise<Session> {
  // Give native clients the real viewport before they draw their first prompt.
  // Resizing a pre-rendered welcome screen can leave stale wrapped lines.
  const { columns, rows, isTTY } = process.stdout;
  const size = isTTY && columns > 1 && rows > 1
    ? { cols: Math.min(columns - sidebarWidth(columns), 999), rows: Math.min(rows, 499) }
    : undefined;
  const options: Launch = { ...spec, dir: room.dir, cwd: room.cwd, project: room.project, size };
  return new Promise((accept, reject) => {
    const proc = spawn(process.execPath, [Bun.main, "__terminal"], {
      cwd: room.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true,
      env: { ...process.env, AGENTBRIDGE_PTY: JSON.stringify(options) },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Timed out starting ${spec.client}.`));
    }, 12000);
    proc.once("error", err => { clearTimeout(timer); reject(err); });
    proc.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(stderr.trim() || `${spec.client} exited before startup.`));
    });
    proc.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
    proc.stdout!.on("data", chunk => {
      stdout += chunk;
      if (!stdout.includes("\n")) return;
      clearTimeout(timer);
      try {
        const session = JSON.parse(stdout.split("\n")[0]);
        proc.stdout!.destroy();
        proc.stderr!.destroy();
        proc.unref();
        accept(session);
      } catch {
        proc.kill();
        reject(new Error(`Invalid startup response from ${spec.client}.`));
      }
    });
  });
}

/** `history` is the number of history lines to receive before the screen. */
export function attach(session: Session, onData: (data: Buffer) => void, onClose: () => void,
                       cols: number, rows: number, history = 0): Socket {
  const socket = createConnection(session.socket);
  socket.write(`open ${cols} ${rows}${history ? " history " + history : ""}\n`);
  socket.on("data", onData);
  socket.on("error", () => socket.destroy());
  socket.on("close", onClose);
  return socket;
}

/** The last lines on an agent's screen. Empty for an agent that has none to
 * show, or whose owner is from a build that doesn't know the request. */
export function peek(session: Session, lines: number): Promise<string[]> {
  return new Promise(done => {
    const parts: Buffer[] = [];
    let size = 0;
    let cut = false;
    const socket = createConnection(session.socket);
    // Part of a screen would misrepresent it, so take all of it or nothing.
    const drop = () => { cut = true; socket.destroy(); };
    const deadline = setTimeout(drop, 1000);
    socket.on("connect", () => socket.write(`peek ${lines}\n`));
    socket.on("data", (chunk: Buffer) => {
      parts.push(chunk);
      size += chunk.length;
      if (size > 1_000_000) drop();
    });
    socket.on("error", drop);
    socket.on("close", () => {
      clearTimeout(deadline);
      done(size && !cut ? Buffer.concat(parts).toString().split("\n").slice(-lines) : []);
    });
  });
}

export function resize(session: Session, cols: number, rows: number) {
  const socket = createConnection(session.socket);
  socket.on("connect", () => socket.end(`resize ${cols} ${rows}\n`));
  socket.on("error", () => socket.destroy());
}

export async function stopSessions(dir: string, selected = sessions(dir)) {
  // Keep the room locked until every stop has settled, even if a socket
  // disappeared while the operator was confirming the shutdown.
  const results = await Promise.allSettled(selected.map(session => new Promise<void>((done, fail) => {
    const socket = createConnection(session.socket);
    socket.setTimeout(5000, () => socket.destroy(new Error(`Timed out stopping ${session.id}`)));
    socket.on("connect", () => socket.write("stop\n"));
    socket.on("error", fail);
    socket.on("close", () => done());
  })));
  const failed = results.find(r => r.status === "rejected");
  if (failed) throw failed.reason;
  return selected.length;
}
