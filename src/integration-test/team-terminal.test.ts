import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeClaudeProjectDir } from "../claude-session";
import { isProcessAlive } from "../process-lifecycle";
import { listWorkspaces } from "../team/workspace";
import { labelSeat, savedTeam } from "../team/lineup";
import { createConnection, createServer, type Socket } from "node:net";
import { historyEnd } from "../team/pane";
import { palette } from "../team/room-sidebar";
import { attach, peek, resize, sessions, stopSessions } from "../team/sessions";
import { TeamStore } from "../team/store";

const cli = join(import.meta.dir, "..", "cli.ts");
let dir: string;
let root: string;
let env: NodeJS.ProcessEnv;

async function waitFor(condition: () => boolean, label: string, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > end) throw new Error("Timeout waiting for " + label);
    await Bun.sleep(30);
  }
}

async function initialSize() {
  const path = join(dir, "probe.size");
  await waitFor(() => existsSync(path) && !!readFileSync(path, "utf8").trim(), "initial PTY size");
  return readFileSync(path, "utf8").trim();
}

async function command(...args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const result = await proc.exited;
  if (result !== 0) throw new Error(await new Response(proc.stderr).text());
  return new Response(proc.stdout).text();
}

function stubInteractiveClients(beforeReady = "") {
  for (const name of ["claude", "codex", "agy"]) {
    writeFileSync(join(dir, "bin", name), `#!/bin/bash
printf '%s\\0' "$@" > "$HOME/$AGENTBRIDGE_UNIT.args"
${beforeReady}
echo $$ >> "$HOME/$AGENTBRIDGE_UNIT.starts"
echo "ready-$AGENTBRIDGE_UNIT"
while read -r line; do echo "$line" >> "$HOME/$AGENTBRIDGE_UNIT.input"; done
`, { mode: 0o700 });
  }
}

function transcript(...parts: string[]) {
  const file = join(dir, ...parts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{}\n");
  return file;
}

function codexTurn(sandbox: string) {
  return JSON.stringify({ type: "turn_context", payload: { sandbox_policy: { type: sandbox } } }) + "\n";
}

function nativeArgs(id: string) {
  return readFileSync(join(dir, id + ".args"), "utf8").split("\0").slice(0, -1);
}

const names = (status: { units: { id: string }[] }) => status.units.map(u => u.id);

describe.skipIf(process.platform === "win32")("native room sessions", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "abg-terminal-"));
    root = join(dir, "state");
    mkdirSync(join(dir, "bin"));
    env = { AGENTBRIDGE_BASE_DIR: root, HOME: dir, PATH: join(dir, "bin") + ":" + process.env.PATH };
    writeFileSync(join(dir, "bin", "probe"), `#!/bin/bash
echo $$ > "$HOME/$AGENTBRIDGE_UNIT.pid"
stty size > "$HOME/$AGENTBRIDGE_UNIT.size"
echo -e "\\033[33mready-$AGENTBRIDGE_UNIT\\033[0m"
while read -r line; do
  if [[ "$line" == $'\\a'delta ]]; then line="bell-delta"; fi
  echo "unit=$AGENTBRIDGE_UNIT input=$line size=$(stty size)"
done
`, { mode: 0o700 });
  });
  afterEach(async () => {
    for (const room of listWorkspaces(root)) await stopSessions(room.dir);
    rmSync(dir, { recursive: true, force: true });
  });

  test("starts the client at the actual room size before its first draw", async () => {
    let output = "";
    const view = Bun.spawn([process.execPath, cli, "start", "probe"], {
      cwd: dir, env,
      terminal: { cols: 143, rows: 45, data(_, bytes) { output += Buffer.from(bytes).toString(); } },
    });
    const tty = view.terminal!;
    try {
      await waitFor(() => output.includes("AgentBridge"), "dashboard");
      expect(await initialSize()).toBe("45 121");
      tty.write("Q");
      expect(await view.exited).toBe(0);
    } finally {
      if (view.exitCode === null) view.kill();
      tty.close();
    }
  }, 10000);

  test("an empty dashboard offers a clickable N to start the first room in the current directory", async () => {
    stubInteractiveClients();
    let output = "";
    const view = Bun.spawn([process.execPath, cli, "attach"], {
      cwd: dir, env,
      terminal: { cols: 120, rows: 32, data(_, bytes) { output += Buffer.from(bytes).toString(); } },
    });
    const tty = view.terminal!;
    try {
      await waitFor(() => Bun.stripANSI(output).includes("N New room"), "empty dashboard actions");
      expect(output).toContain("No local rooms yet.");
      expect(listWorkspaces(root)).toHaveLength(0);
      tty.write("\x1b[<0;4;31M\x1b[<0;4;31m");
      await waitFor(() => output.includes("New room name"), "name prompt");
      tty.write("first");
      await waitFor(() => Bun.stripANSI(output).includes("› first"), "typed name");
      tty.write("\r");
      await waitFor(() => Bun.stripANSI(output).includes("/ first"), "first room");
      const [room] = listWorkspaces(root);
      expect(room.cwd).toBe(realpathSync(dir));
      expect(sessions(room.dir).map(s => s.id).sort()).toEqual(["agy", "claude", "codex"]);
      tty.write("Q");
      expect(await view.exited).toBe(0);
    } finally {
      if (view.exitCode === null) view.kill();
      tty.close();
    }
  }, 10000);

  test("dashboard N creates a room in the selected Git subdirectory after just the name", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
    git("init", "-b", "main");
    git("-c", "user.name=Room test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=" + join(dir, "unused"), "commit", "--allow-empty", "-m", "init");
    stubInteractiveClients();
    const nested = join(dir, "feature");
    mkdirSync(nested);
    let output = "";
    const view = Bun.spawn([process.execPath, cli, "start", "probe", "--save"], {
      cwd: nested, env,
      terminal: { cols: 120, rows: 32, data(_, bytes) { output += Buffer.from(bytes).toString(); } },
    });
    const tty = view.terminal!;
    try {
      await waitFor(() => output.includes("AgentBridge"), "dashboard");
      tty.write("N");
      await waitFor(() => output.includes("New room name"), "name prompt");
      tty.write("secondary");
      await waitFor(() => Bun.stripANSI(output).includes("› secondary"), "typed name");
      output = "";
      tty.write("\r");
      await waitFor(() => Bun.stripANSI(output).includes("/ secondary") || output.includes("Base ref"), "room creation");
      expect(output).not.toContain("Base ref");
      const room = listWorkspaces(root).find(r => r.name === "secondary")!;
      expect(room.cwd).toBe(realpathSync(nested));
      expect(sessions(room.dir).map(s => s.id)).toEqual(["probe"]);
      tty.write("Q");
      expect(await view.exited).toBe(0);
    } finally {
      if (view.exitCode === null) view.kill();
      tty.close();
    }
  }, 10000);

  function attachDashboard() {
    const cols = 130, rows = 30;
    const screen = new Terminal({ cols, rows, allowProposedApi: true });
    const view = Bun.spawn([process.execPath, cli, "attach"], {
      cwd: dir, env, terminal: { cols, rows, data(_, bytes) { screen.write(Buffer.from(bytes)); } },
    });
    const tty = view.terminal!;
    const lines = () => Array.from({ length: rows }, (_, y) =>
      screen.buffer.active.getLine(y)!.translateToString(true));
    // The dashboard shows the end of the selected agent's terminal, too. Its
    // output only counts as open without the dashboard's or a menu's actions.
    const visible = (text: string) => waitFor(() => {
      const now = lines();
      return now.some(line => line.includes(text)) && !(text.startsWith("ready-") && now.some(line => /Q Detach|Esc Cancel/.test(line)));
    }, text);
    async function click(text: string, split = false, offset = 0) {
      await visible(text);
      const current = lines();
      const y = current.findIndex(line => line.includes(text));
      const x = current[y].indexOf(text) + offset;
      const point = `;${x + 1};${y + 1}`;
      tty.write("\x1b[<0" + point);
      if (split) await Bun.sleep(60);
      tty.write("M\x1b[<0" + point + "m");
    }
    async function requestClose(key: "c" | "C" | "\x11" = "\x11") {
      tty.write(key);
      await visible("▌  Room");
      await visible("Close room ");
      await visible("Project");
      await visible("All");
      await visible("Esc Cancel");
      await visible("Enter Confirm");
    }
    async function requestForget() {
      tty.write("\x1b[3~");
      await visible("Forget room main?");
      await visible("Esc Cancel");
      await visible("Enter Confirm");
    }
    async function detach() {
      tty.write("Q");
      expect(await view.exited).toBe(0);
    }
    function dispose() {
      if (view.exitCode === null) view.kill();
      tty.close();
      screen.dispose();
    }
    return { rows, lines, tty, visible, click, requestClose, requestForget, detach, dispose };
  }

  function stubRawProbe() {
    writeFileSync(join(dir, "bin", "probe"), `#!/bin/bash
stty raw -echo
printf '\\033[?1hready-%s!' "$AGENTBRIDGE_UNIT"
exec cat > "$HOME/$AGENTBRIDGE_UNIT.input"
`, { mode: 0o700 });
  }

  test("Ctrl+Q closes just the selected room, stays on the dashboard and allows exact resume", async () => {
    stubInteractiveClients("trap 'sleep 0.2; : > \"$HOME/claude.stopped\"; exit' TERM");
    await command("start", "probe", "--detach");
    const main = listWorkspaces(root)[0];
    const other = sessions(main.dir);
    const start = (...clients: string[]) => command("start", "--room", "tests", ...clients, "--detach");
    const { cwd } = JSON.parse(await start("claude", "probe"));
    const selected = listWorkspaces(root).find(room => room.name === "tests")!;
    const original = sessions(selected.dir);
    expect(original).toHaveLength(2);
    await waitFor(() => existsSync(join(dir, "claude.starts")), "initial Claude launch");
    const args = nativeArgs("claude");
    expect(args).toContain("--session-id");
    const id = args[args.indexOf("--session-id") + 1];
    transcript(".claude", "projects", encodeClaudeProjectDir(cwd), id + ".jsonl");
    const { visible, tty, requestClose, detach, dispose } = attachDashboard();
    try {
      await visible("/ main");
      tty.write("\x1b[C");
      await visible("/ tests");
      await requestClose();
      tty.write("\x1b");
      await visible("Q Detach");
      await visible("/ tests");
      expect(sessions(selected.dir)).toEqual(original);
      await requestClose();
      await visible("Stops 2 agents");
      tty.write("\r");
      await visible("/ main");
      expect(listWorkspaces(root).find(r => r.dir === selected.dir)?.closed).toBeTrue();
      expect(existsSync(join(dir, "claude.stopped"))).toBeTrue();
      expect(sessions(selected.dir)).toHaveLength(0);
      expect(sessions(main.dir)).toEqual(other);
      await detach();
    } finally { dispose(); }
    rmSync(join(dir, "claude.starts"));
    expect(names(JSON.parse(await start()))).toEqual(["claude", "probe"]);
    await waitFor(() => existsSync(join(dir, "claude.starts")), "Claude restart");
    expect(nativeArgs("claude").slice(-2)).toEqual(["--resume", id]);
  }, 15000);

  test("Ctrl+Q can be cancelled from help and from a partially entered room name", async () => {
    await command("start", "probe", "--detach");
    const { click, visible, tty, requestClose, detach, dispose } = attachDashboard();
    try {
      await click("? Help");
      await visible("Close shortcuts");
      await requestClose();
      await click("Esc Cancel");
      await visible("Close shortcuts");
      tty.write("?");
      await click("N New room");
      await visible("New room name");
      tty.write("unfinished");
      await visible("unfinished▌");
      await requestClose();
      await visible("Stops 1 agent ");
      tty.write("\x1b");
      await visible("unfinished▌");
      tty.write("\x1b");
      await visible("Q Detach");
      await detach();
      expect(listWorkspaces(root)).toHaveLength(1);
    } finally { dispose(); }
  }, 10000);

  test("Ctrl+Q rejects a changed roster until the operator reconfirms from an agent", async () => {
    await command("start", "probe", "--detach");
    const room = listWorkspaces(root)[0];
    const { click, visible, tty, requestClose, detach, dispose } = attachDashboard();
    try {
      await visible("/ main");
      await requestClose();
      await visible("Stops 1 agent ");
      await command("add", "probe", "--detach");
      const current = sessions(room.dir);
      expect(current).toHaveLength(2);
      tty.write("\r");
      await visible("The room changed");
      expect(sessions(room.dir)).toEqual(current);
      await click("probe-2");
      await visible("▌○ probe-2");
      await click("Enter Open");
      await visible("ready-probe-2");
      await requestClose();
      await visible("Stops 2 agents");
      tty.write("\r");
      await visible("No open rooms.");
      expect(sessions(room.dir)).toHaveLength(0);
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("stopping an interactive agent kills a same-group helper that ignores TERM and redirects stdio", async () => {
    const pidFile = join(dir, "helper.pid");
    writeFileSync(join(dir, "bin", "probe"), `#!/bin/bash
trap 'exit' TERM
/bin/bash -c 'trap "" TERM HUP; echo $$ > "$HOME/helper.pid"; exec sleep 15' </dev/null >/dev/null 2>&1 &
wait
`, { mode: 0o700 });
    await command("start", "probe", "--detach");
    await waitFor(() => existsSync(pidFile) && !!readFileSync(pidFile, "utf8").trim(), "interactive helper");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(isProcessAlive(pid)).toBeTrue();
    expect(await command("stop")).toContain("Stopped 1");
    await waitFor(() => !isProcessAlive(pid), "TERM-resistant helper to exit");
  }, 15000);

  test("Ctrl+Q cancellation restores the same agent and a second press passes through in full screen", async () => {
    stubRawProbe();
    await command("start", "probe", "probe", "--detach");
    const room = listWorkspaces(root)[0];
    const original = sessions(room.dir);
    const { click, visible, tty, lines, requestClose, detach, dispose } = attachDashboard();
    const fullScreen = () => waitFor(() => lines().includes("ready-probe-2!"), "full-screen probe-2");
    try {
      await click("probe-2");
      await visible("▌○ probe-2");
      await click("Enter Open");
      await visible("ready-probe-2!");
      await requestClose();
      tty.write("\x1b");
      await visible("ready-probe-2!");
      await visible("Ctrl+G");
      tty.write("\x1b[18~");
      await fullScreen();
      await requestClose();
      tty.write("\x1b");
      await fullScreen();
      const capture = join(dir, "probe-2.input");
      expect(readFileSync(capture, "utf8")).toBe("");
      await requestClose();
      tty.write("\x11");
      await fullScreen();
      tty.write("cCQ");
      await waitFor(() => readFileSync(capture, "utf8") === "\x11cCQ", "one native Ctrl+Q followed by printable shortcuts");
      tty.write("\x07");
      await visible("Q Detach");
      await detach();
      expect(sessions(room.dir)).toEqual(original);
    } finally { dispose(); }
  }, 15000);

  test("Ctrl+Q inside an agent refreshes the other rooms and reports unreadable state on the dashboard", async () => {
    await command("start", "probe", "--detach");
    const view = attachDashboard();
    try {
      await view.click("Enter Open");
      await view.visible("ready-probe");
      await command("team", "--room", "second", "goal", "Review the changes");
      await view.requestClose();
      await view.visible("2 rooms");
      await view.click("Esc Cancel");
      await view.visible("ready-probe");
      const second = listWorkspaces(root).find(r => r.name === "second")!;
      const metadata = join(second.dir, "workspace.json");
      const original = readFileSync(metadata);
      try {
        writeFileSync(metadata, "{");
        view.tty.write("\x11");
        await view.visible("Cannot read workspace metadata");
        await view.visible("Q Detach");
      } finally { writeFileSync(metadata, original); }
      await view.detach();
      expect(names(JSON.parse(await command("team")))).toEqual(["probe"]);
    } finally { view.dispose(); }
  }, 15000);

  test("X stops only the selected agent and Q detaches from its running peer", async () => {
    await command("start", "probe", "probe", "--detach");
    const room = listWorkspaces(root)[0];
    const peer = sessions(room.dir).find(session => session.id === "probe")!;
    // Two copies of one command differ by key, also when an ID is used again.
    const keys = savedTeam(room).map(seat => seat.chatKey);
    expect(keys.every(Boolean) && keys[0] !== keys[1]).toBe(true);
    const store = new TeamStore(room.dir);
    const { click, visible, tty, detach, dispose } = attachDashboard();
    try {
      await click("probe-2");
      await visible("▌○ probe-2");
      tty.write("X");
      await visible("▌  Agent     probe-2");
      await visible("It has no assignment and no unread mail.");
      // Another terminal can make it the driver while the question is open.
      const db = new Database(join(room.dir, "team.sqlite"), { readonly: true });
      const { session } = db.query<{ session: string }, []>("SELECT session FROM units WHERE id = 'probe-2'").get()!;
      db.close();
      store.claim(session, "Ship it");
      await visible("Drops the driver role.");
      tty.write("\r");
      await waitFor(() => sessions(room.dir).length === 1, "selected agent to stop");
      await visible("probe-2 stopped.");
      expect(sessions(room.dir)).toEqual([peer]);
      // It stays in the list, where Enter starts it alone and X removes it.
      await visible("▌· probe-2");
      tty.write("\r");
      await visible("ready-probe-2");
      expect(sessions(room.dir)).toHaveLength(2);
      await click("×", false, 0);
      await visible("▌  Agent     probe");
      await click("Esc Cancel");
      await visible("ready-probe-2");
      tty.write("\x07");
      await visible("▌○ probe-2");
      tty.write("x");
      await visible("▌  Agent     probe-2");
      tty.write("\r");
      await visible("▌· probe-2");
      tty.write("x");
      await visible("Remove probe-2 from the room?");
      tty.write("\r");
      await visible("probe-2 left the room.");
      expect(savedTeam(room).map(seat => seat.id)).toEqual(["probe"]);
      await detach();
      expect(sessions(room.dir)).toEqual([peer]);
      // A new agent with the old ID is not the one that was removed.
      await command("add", "probe", "--detach");
      expect(savedTeam(room)[1]).toMatchObject({ id: "probe-2", command: "probe" });
      expect(keys).not.toContain(savedTeam(room)[1].chatKey);
    } finally { store.close(); dispose(); }
  }, 10000);

  test("P limits one agent to its own permissions, the room remembers it and its peer keeps full access", async () => {
    stubInteractiveClients();
    env.AGENTBRIDGE_SAFE = "0";
    const full = "--dangerously-skip-permissions";
    await command("start", "claude", "claude", "--detach");
    const room = listWorkspaces(root)[0];
    const starts = (id: string) => {
      const file = join(dir, id + ".starts");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
    };
    await waitFor(() => starts("claude") === 1, "first launch");
    expect(nativeArgs("claude")).toContain(full);
    const peer = sessions(room.dir).find(session => session.id === "claude-2")!;
    const { visible, tty, detach, dispose } = attachDashboard();
    try {
      await visible("▌○ claude ");
      tty.write("p");
      await visible("Limit claude to its own permissions?");
      tty.write("\x1b[B\r");
      await visible("claude starts with the new permissions next time.");
      expect(starts("claude")).toBe(1);
      expect(savedTeam(room).map(seat => seat.safe)).toEqual([true, undefined]);
      tty.write("p");
      await visible("Lift the limit on claude?");
      tty.write("\x1b[B\r");
      await waitFor(() => !savedTeam(room)[0].safe, "limit lifted");
      await visible("Q Detach");
      tty.write("P");
      await visible("Limit claude to its own permissions?");
      tty.write("\r");
      await visible("claude restarted.");
      await waitFor(() => starts("claude") === 2, "limited launch");
      expect(nativeArgs("claude")).not.toContain(full);
      expect(sessions(room.dir)).toContainEqual(peer);
      await detach();
    } finally { dispose(); }

    await command("stop");
    await command("start", "--detach");
    await waitFor(() => starts("claude") === 3, "launch after a room restart");
    expect(nativeArgs("claude")).not.toContain(full);
    const socket = attach(sessions(room.dir).find(session => session.id === "claude-2")!, () => {}, () => {}, 90, 25);
    try {
      await waitFor(() => starts("claude-2") > 0, "peer launch");
      expect(nativeArgs("claude-2")).toContain(full);
    } finally { socket.destroy(); }
  }, 20000);

  test("a Codex chat with full access reopens without it, also when an earlier launch never used the chat", async () => {
    stubInteractiveClients();
    // Record only real launches, and answer like Codex when asked for its settings.
    const stub = join(dir, "bin", "codex");
    writeFileSync(stub, readFileSync(stub, "utf8").replace("#!/bin/bash\n", `#!/bin/bash
if [ "$1" = app-server ]; then
  read -r a; read -r b; read -r c
  echo '{"id":2,"result":{"config":{"sandbox_mode":"workspace-write"}}}'
  exit
fi
`));
    const id = crypto.randomUUID();
    const chat = transcript(".codex", "sessions", `rollout-${id}.jsonl`);
    writeFileSync(chat, codexTurn("danger-full-access"));
    await command("start", "codex", "--detach");
    const room = listWorkspaces(root)[0];
    const store = new TeamStore(room.dir);
    const own = 'sandbox_mode="workspace-write"';
    const launch = async (safe?: string) => {
      await command("stop");
      rmSync(join(dir, "codex.starts"), { force: true });
      if (safe) env.AGENTBRIDGE_SAFE = safe; else delete env.AGENTBRIDGE_SAFE;
      await command("start", "--detach");
      await waitFor(() => existsSync(join(dir, "codex.starts")), "Codex launch");
      return nativeArgs("codex");
    };
    try {
      const [record] = readdirSync(join(room.dir, "terminals"));
      store.rememberConversation(record.replace(".json", ""), "codex", id);
      const full = await launch("0");
      expect(full).toContain("--yolo");
      expect(full).not.toContain(own);
      // Neither launch runs a turn, so the chat still holds full access.
      for (let i = 0; i < 2; i++) {
        const args = await launch();
        expect(args).not.toContain("--yolo");
        expect(args.slice(args.indexOf("resume")).filter(arg => arg !== "-c")).toEqual(["resume", 'approval_policy="on-request"', 'approvals_reviewer="user"', own, id]);
      }
      writeFileSync(chat, codexTurn("danger-full-access") + codexTurn("read-only"));
      const kept = await launch();
      expect(kept.slice(kept.indexOf("resume"))).toEqual(["resume", id]);
    } finally { store.close(); }
  }, 20000);

  test("a double click opens a room or an agent, two slow clicks only select", async () => {
    await command("start", "probe", "probe", "--detach");
    await command("start", "--room", "tests", "probe", "--detach");
    const { visible, lines, tty, click, detach, dispose } = attachDashboard();
    try {
      await visible("/ main");
      await click("○ tests");
      await visible("/ tests");
      await Bun.sleep(450);
      await click("○ tests");
      await Bun.sleep(150);
      expect(lines().join("\n")).toContain("Q Detach");
      await Bun.sleep(450);
      await click("○ main");
      await click("○ main");
      await visible("ready-probe");
      expect(lines().join("\n")).not.toContain("Q Detach");
      tty.write("\x07");
      await visible("Q Detach");
      await click("○ probe-2");
      await click("○ probe-2");
      await visible("ready-probe-2");
      tty.write("\x07");
      await visible("Q Detach");
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("Ctrl+S and Ctrl+A cycle in opposite directions and reach the agent in full screen", async () => {
    stubRawProbe();
    await command("start", "probe", "probe", "probe", "--detach");
    const { visible, lines, tty, click, detach, dispose } = attachDashboard();
    try {
      await click("Enter Open");
      await visible("ready-probe!");
      for (const id of ["probe-2", "probe-3", "probe"]) {
        tty.write("\x13");
        await visible("ready-" + id + "!");
      }
      for (const id of ["probe-3", "probe-2"]) {
        tty.write("\x01");
        await visible("ready-" + id + "!");
      }
      tty.write("\x1b[18~");
      await waitFor(() => lines().includes("ready-probe-2!"), "full-screen probe-2");
      const capture = join(dir, "probe-2.input");
      tty.write("\x13");
      await waitFor(() => existsSync(capture) && readFileSync(capture, "utf8") === "\x13", "native Ctrl+S");
      tty.write("\x01");
      await waitFor(() => readFileSync(capture, "utf8") === "\x13\x01", "native Ctrl+A");
      tty.write("\x07");
      await visible("Q Detach");
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("arrows navigate the dashboard and reach the active terminal unchanged", async () => {
    stubRawProbe();
    await command("start", "probe", "probe", "--detach");
    await command("team", "--room", "tests", "goal", "Review navigation");
    const { visible, tty, detach, dispose } = attachDashboard();
    try {
      await visible("/ main");
      tty.write("\x1b[C");
      await visible("/ tests");
      tty.write("\x1bO");
      await Bun.sleep(20);
      tty.write("D");
      await visible("/ main");
      tty.write("\x1b[B");
      await visible("▌○ probe-2");
      tty.write("\x1b[A");
      await visible("▌○ probe ");
      tty.write("\x1bOB\r");
      await visible("ready-probe-2");
      const arrows = "\x1bOA\x1bOB\x1bOC\x1bOD";
      const capture = join(dir, "probe-2.input");
      tty.write(arrows);
      await waitFor(() => existsSync(capture) && readFileSync(capture, "utf8") === arrows, "native arrow keys");
      tty.write("\x07\x1bOC");
      await visible("/ tests");
      expect(readFileSync(capture, "utf8")).toBe(arrows);
      tty.write("\x1b");
      await Bun.sleep(10);
      tty.write("[D");
      await visible("/ main");
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("dashboard clicks select a room and client, activate actions and return from the sidebar", async () => {
    await command("start", "probe", "probe", "--detach");
    await command("team", "--room", "tests", "goal", "Review navigation");
    const { rows, lines, tty, visible, click, detach, dispose } = attachDashboard();
    try {
      await click("N New room", true);
      await visible("New room name");
      await click("Esc Cancel");
      await visible("N New room");
      await click("· tests");
      await visible("Review navigation");
      await visible("Enter Reopen");
      await click("○ main");
      await visible("Enter Open");
      await click("probe-2");
      await visible("▌○ probe-2");
      await click("Enter Open");
      await visible("ready-probe-2");
      await click("←");
      await visible("N New room");
      await click("Enter Open");
      await visible("ready-probe-2");
      await visible("Ctrl+G");
      expect(lines()[rows - 2]).toContain("Rooms");
      expect(lines()[rows - 1]).not.toContain("Rooms");
      await click("Ctrl+G");
      await visible("N New room");
      await click("+ Add agent");
      await visible("Agent command");
      tty.write("\x1b");
      await visible("G Set objective");
      await click("G Set objective");
      await visible("New objective, clears assignments and mail ›");
      await click("Esc Cancel");
      await visible("? Help");
      await click("? Help");
      await visible("Close shortcuts");
      await click("Close shortcuts");
      await visible("Q Detach");
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("c closes only the selected room across dashboards and start restores its saved team", async () => {
    await command("start", "probe", "--detach");
    const [main] = listWorkspaces(root);
    const original = sessions(main.dir);
    await command("start", "--room", "review", "probe", "probe", "--goal", "Audit changes", "--detach");
    const review = listWorkspaces(root).find(r => r.name === "review")!;
    const agents = sessions(review.dir);
    expect(agents).toHaveLength(2);
    const view = attachDashboard();
    const observer = attachDashboard();
    try {
      await observer.visible("○ review");
      await view.click("○ review");
      await view.visible("/ review");
      await view.requestClose("c");
      view.tty.write("\x1b");
      await view.visible("Q Detach");
      await view.visible("/ review");
      expect(sessions(review.dir)).toEqual(agents);
      await view.requestClose("c");
      view.tty.write("\r");
      await view.visible("/ main");
      await waitFor(() => !observer.lines().some(l => l.includes("○ review")), "room hidden in second dashboard");
      expect(sessions(review.dir)).toHaveLength(0);
      expect(sessions(main.dir)).toEqual(original);
      await command("start", "--room", "review", "--plan");
      await command("attach", "--room", "review");
      await command("stop", "--room", "review");
      let output = "";
      const explicit = Bun.spawn([process.execPath, cli, "attach", "--room", "review"], {
        cwd: dir, env, terminal: { cols: 120, rows: 24, data(_, bytes) { output += Buffer.from(bytes); } },
      });
      try {
        await waitFor(() => output.includes("abg start --room review"), "closed room guidance");
        expect(await explicit.exited).not.toBe(0);
        expect(output).not.toContain("/ main");
      } finally {
        if (explicit.exitCode === null) explicit.kill();
        explicit.terminal!.close();
      }
      await expect(command("start", "--room", "review", "missing-abg-probe", "--detach")).rejects.toThrow();
      expect(listWorkspaces(root).find(r => r.name === "review")?.closed).toBeTrue();
      const resumed = JSON.parse(await command("start", "--room", "review", "--detach"));
      expect(resumed.goal).toBe("Audit changes");
      expect(names(resumed)).toEqual(["probe", "probe-2"]);
      await observer.visible("○ review");
      await observer.detach();
      await view.detach();
    } finally { view.dispose(); observer.dispose(); }
  }, 20000);

  test("C opens on Room, arrows select Project, and reopening one room leaves its sibling hidden", async () => {
    await command("start", "probe", "--detach");
    await command("start", "--room", "review", "probe", "--detach");
    const project = listWorkspaces(root);
    const agents = project.map(room => sessions(room.dir));
    const lineups = project.map(savedTeam);
    const other = join(dir, "other");
    mkdirSync(other);
    execFileSync(process.execPath, [cli, "start", "--room", "untouched", "probe", "--detach"], {
      cwd: other, env, stdio: "pipe",
    });
    const untouched = listWorkspaces(root).find(r => r.name === "untouched")!;
    const peer = sessions(untouched.dir);
    expect(peer).toHaveLength(1);
    const view = attachDashboard();
    try {
      await view.visible("/ main");
      await view.visible("○ review");
      await view.requestClose("C");
      await view.visible("Stops 1 agent ");
      view.tty.write("\x1b[B");
      await view.visible("▌  Project");
      await view.visible("Stops 2 agents");
      await view.click("Esc Cancel");
      await view.visible("Q Detach");
      expect(project.map(room => sessions(room.dir))).toEqual(agents);
      await view.requestClose("C");
      view.tty.write("\x1b[B");
      await view.visible("▌  Project");
      view.tty.write("\r");
      await view.visible("/ untouched");
      for (const room of project) expect(sessions(room.dir)).toHaveLength(0);
      expect(project.map(savedTeam)).toEqual(lineups);
      expect(sessions(untouched.dir)).toEqual(peer);
      await view.detach();
    } finally { view.dispose(); }
    const resumed = JSON.parse(await command("start", "--room", "main", "--detach"));
    expect(names(resumed)).toEqual(["probe"]);
    const reopened = attachDashboard();
    try {
      await reopened.visible("/ main");
      await reopened.visible("○ untouched");
      expect(reopened.lines().join("\n")).not.toContain("review");
      await reopened.detach();
    } finally { reopened.dispose(); }
  }, 20000);

  test("Close All from the footer checks every roster before it stops rooms across projects", async () => {
    await command("start", "probe", "--detach");
    const other = join(dir, "other");
    mkdirSync(other);
    const inOtherProject = (...args: string[]) => execFileSync(process.execPath, [cli, ...args, "--detach"], {
      cwd: other, env, stdio: "pipe",
    });
    inOtherProject("start", "probe");
    const rooms = listWorkspaces(root);
    expect(rooms).toHaveLength(2);
    const view = attachDashboard();
    try {
      await view.visible("Q Detach");
      await view.click("C Close…");
      await view.visible("▌  Room");
      await view.click("All");
      await view.visible("▌  All");
      await view.visible("Stops 2 agents");
      inOtherProject("add", "probe");
      const active = rooms.map(room => sessions(room.dir));
      const lineups = rooms.map(savedTeam);
      await view.click("Enter Confirm");
      await view.visible("The room changed");
      expect(rooms.map(room => sessions(room.dir))).toEqual(active);
      expect(listWorkspaces(root)).toEqual(rooms);
      await view.click("C Close…");
      await view.visible("▌  Room");
      view.tty.write("\x1b[B\x1b[B");
      await view.visible("▌  All");
      await view.visible("Stops 3 agents");
      view.tty.write("\x1b[A");
      await view.visible("▌  Project");
      await view.click("All");
      await view.visible("▌  All");
      await view.click("Enter Confirm");
      await view.visible("No open rooms.");
      expect(listWorkspaces(root)).toEqual(rooms.map(room => ({ ...room, closed: true })));
      for (const room of rooms) expect(sessions(room.dir)).toHaveLength(0);
      expect(rooms.map(savedTeam)).toEqual(lineups);
      await view.detach();
    } finally { view.dispose(); }
  }, 20000);

  test("sidebar close buttons target the right scope and a changed roster cancels the entire project close", async () => {
    await command("start", "probe", "--detach");
    await command("start", "--room", "tests", "probe", "--detach");
    const rooms = listWorkspaces(root);
    const view = attachDashboard();
    try {
      await view.visible("/ main");
      await view.click("○ main", false, 18);
      await view.visible("▌  Room");
      await view.click("Esc Cancel");
      await view.visible("/ main");
      await view.click("×");
      await view.visible("▌  Project");
      await view.visible("2 rooms");
      await command("add", "--room", "tests", "probe", "--detach");
      const active = rooms.map(room => sessions(room.dir));
      await view.click("Enter Confirm");
      await view.visible("The room changed");
      expect(rooms.map(room => sessions(room.dir))).toEqual(active);
      expect(listWorkspaces(root)).toEqual(rooms);
      await view.detach();
    } finally { view.dispose(); }
  }, 15000);

  test("Delete forgets a room only after confirmation and preserves project files", async () => {
    const file = join(dir, "notes.txt");
    writeFileSync(file, "local edits");
    await command("start", "probe", "--detach");
    const [room] = listWorkspaces(root);
    const agents = sessions(room.dir);
    const { visible, requestForget, tty, detach, dispose } = attachDashboard();
    try {
      await visible("/ main");
      await requestForget();
      tty.write("\x1b");
      await visible("Q Detach");
      expect(listWorkspaces(root)).toEqual([room]);
      expect(sessions(room.dir)).toEqual(agents);
      await requestForget();
      tty.write("\r");
      await visible("No local rooms yet.");
      expect(listWorkspaces(root)).toHaveLength(0);
      expect(readFileSync(file, "utf8")).toBe("local edits");
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("forget cancels a pending objective on another dashboard without recreating the room", async () => {
    await command("team", "goal", "Old objective");
    const [main] = listWorkspaces(root);
    await command("team", "--room", "other", "goal", "Keep this objective");
    const owner = attachDashboard();
    const editor = attachDashboard();
    try {
      await owner.visible("/ main");
      await editor.visible("/ main");
      editor.tty.write("g");
      await editor.visible("New objective, clears assignments and mail ›");
      editor.tty.write("Stale objective");
      await editor.visible("Stale objective");
      await owner.requestForget();
      owner.tty.write("\r");
      await owner.visible("Room forgotten.");
      await editor.visible("Prompt cancelled.");
      await editor.visible("/ other");
      expect(existsSync(main.dir)).toBeFalse();
      expect(JSON.parse(await command("team", "--room", "other")).goal).toBe("Keep this objective");
      await editor.detach();
      await owner.detach();
    } finally { owner.dispose(); editor.dispose(); }
  }, 15000);

  test("renaming a live room keeps its agents and frees the old name for an independent room", async () => {
    stubInteractiveClients();
    const goal = "Prepare the release";
    await command("start", "probe", "--goal", goal, "--detach");
    const live = () => sessions(listWorkspaces(root)[0].dir);
    const original = live();
    expect(original).toHaveLength(1);
    const { click, visible, lines, tty, detach, dispose } = attachDashboard();
    try {
      await visible("/ main");
      await click("R Rename");
      await visible("› ▌");
      const prompt = lines().find(line => line.includes("› ▌"));
      expect(prompt).toContain("Rename room");
      expect(prompt).toContain("main");
      tty.write("release");
      await visible("› release▌");
      tty.write("\r");
      await visible("/ release");
      await click("Enter Open");
      await visible("ready-probe");
      await visible("/ release");
      expect(live()).toEqual(original);
      await click("Ctrl+G");
      await visible("Q Detach");
      await detach();
    } finally { dispose(); }

    const plan = async (name: string) => JSON.parse(await command("start", "--room", name, "--plan"));
    const release = await plan("release");
    expect(release).toMatchObject({ name: "release", existing: true, clients: ["probe"], launch: [] });
    expect(sessions(release.dir)).toEqual(original);
    const main = await plan("main");
    expect(main).toMatchObject({ name: "main", existing: false });
    expect(main.dir).not.toBe(release.dir);
    await expect(command("attach", "--room", "main")).rejects.toThrow("No room named");

    const second = JSON.parse(await command("start", "--room", "main", "probe", "--goal", "Audit tests", "--detach"));
    expect(second).toMatchObject({ room: "main", goal: "Audit tests", units: [{ id: "probe" }] });
    const fresh = sessions(main.dir);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].pid).not.toBe(original[0].pid);
    const reopened = JSON.parse(await command("start", "--room", "release", "--detach"));
    expect(reopened).toMatchObject({ room: "release", goal, units: [{ id: "probe" }] });
    expect(sessions(release.dir)).toEqual(original);
  }, 15000);

  test("Enter reopens a stopped room with its saved agents", async () => {
    stubInteractiveClients();
    await command("start", "probe", "--detach");
    await command("stop");
    const { visible, tty, detach, dispose } = attachDashboard();
    try {
      await visible("Enter Reopen");
      tty.write("\r");
      await visible("Start these agents");
      await visible("› probe▌");
      tty.write("\r");
      await visible("Enter Open");
      expect(sessions(listWorkspaces(root)[0].dir).map(s => s.id)).toEqual(["probe"]);
      await detach();
    } finally { dispose(); }
  }, 15000);

  test("a running agent's label survives a room restart and can be cleared without changing its ID", async () => {
    stubInteractiveClients();
    await command("start", "probe", "probe", "--detach");
    const [room] = listWorkspaces(root);
    const original = sessions(room.dir).find(s => s.id === "probe-2")!;
    const first = attachDashboard();
    try {
      await first.click("probe-2");
      await first.visible("▌○ probe-2");
      await first.click("L Label");
      await first.visible("Label for probe-2");
      first.tty.write("Parser");
      await first.visible("› Parser▌");
      first.tty.write("\r");
      await first.visible("Parser  probe-2");
      expect(sessions(room.dir)).toContainEqual(original);
      await first.click("Enter Open");
      await first.visible("ready-probe-2");
      await first.visible("▌○ Parser");
      first.tty.write("check\r");
      await first.visible("unit=probe-2 input=check");
      first.tty.write("\x07");
      await first.visible("Q Detach");
      await first.detach();
    } finally { first.dispose(); }

    await command("stop");
    expect(names(JSON.parse(await command("start", "--detach")))).toEqual(["probe", "probe-2"]);
    const reopened = attachDashboard();
    try {
      await reopened.click("Parser  probe-2");
      await reopened.visible("▌○ Parser  probe-2");
      reopened.tty.write("L");
      await reopened.visible("Label for probe-2");
      for (let value = "Parser"; value; value = value.slice(0, -1)) {
        await reopened.visible("› " + value + "▌");
        reopened.tty.write("\x7f");
      }
      await reopened.visible("› ▌");
      reopened.tty.write("\r");
      await reopened.visible("▌○ probe-2");
      expect(reopened.lines().join("\n")).not.toContain("Parser");
      await reopened.detach();
    } finally { reopened.dispose(); }
  }, 15000);

  test("labels stay local to their saved seats and cannot impersonate a teammate", async () => {
    stubInteractiveClients();
    const team = JSON.parse(await command("start", "agy", "agy", "--detach"));
    const room = { ...listWorkspaces(root)[0], units: team.units };
    const [one, two] = sessions(room.dir).sort((a, b) => a.id.localeCompare(b.id));
    const original = savedTeam(room);
    await labelSeat(room, two, " Parser ");
    for (const label of ["parser", "AGY-2", "all", "bad\x1b[2J"]) {
      await expect(labelSeat(room, one, label)).rejects.toThrow();
    }
    await expect(labelSeat(room, { ...two, socket: "/tmp/previous" }, "Wrong")).rejects.toThrow("changed");
    expect(savedTeam(room)).toEqual([original[0], { ...original[1], label: "Parser" }]);
    await command("add", "agy", "--detach");
    expect(savedTeam(room)[1]).toEqual({ ...original[1], label: "Parser" });
    expect(await command("team")).not.toContain("Parser");
    await command("start", "--room", "other", "agy", "agy", "--detach");
    const other = listWorkspaces(root).find(r => r.name === "other")!;
    expect(savedTeam(other).every(seat => seat.label === undefined)).toBeTrue();
  }, 10000);

  test("switching and resizing preserve the active terminal, and dashboard + appends a saved client", async () => {
    stubInteractiveClients();
    const status = JSON.parse(await command("start", "probe", "probe", "--detach"));
    expect(status.room).toBe("main");
    expect(await initialSize()).toBe("36 120");
    expect(status.units.map((unit: any) => unit.id)).toEqual(["probe", "probe-2"]);
    const room = listWorkspaces(root)[0];
    const records = sessions(room.dir);
    expect(records).toHaveLength(2);
    expect(new Set(records.map(s => s.socket)).size).toBe(2);

    let output = "";
    const decoder = new TextDecoder();
    const view = Bun.spawn([process.execPath, cli, "attach"], {
      cwd: dir, env,
      terminal: { cols: 96, rows: 32, data(_, bytes) { output += decoder.decode(bytes, { stream: true }); } },
    });
    const tty = view.terminal!;
    /** A screen can arrive in pieces. Name every part of it that the test needs. */
    async function key(characters: string, ...parts: string[]) {
      output = "";
      tty.write(characters);
      await waitFor(() => parts.every(part => Bun.stripANSI(output).includes(part)), parts.join(", "));
    }
    try {
      await waitFor(() => output.includes("AgentBridge"), "dashboard");
      await key("\r", "ready-probe", "/ main", "probe-2");
      await waitFor(() => output.includes("38;2;" + palette.accent), "accent color");
      await key("alpha\r", "unit=probe input=alpha size=32 80");
      tty.resize(88, 25);
      await Bun.sleep(200);
      await key("beta\r", "unit=probe input=beta size=25 74");
      await key("\x13", "ready-probe-2");
      expect(output).not.toContain("alpha");
      expect(output).not.toContain("AgentBridge");
      await key("gamma\r", "unit=probe-2 input=gamma");
      await key("\x01", "unit=probe input=beta");
      await key("\x1b[<0;5;10M\x1b[<0;5;10m", "unit=probe-2 input=gamma");
      await key("\x1b[18~", "ready-probe-2");
      await key("raw\r", "unit=probe-2 input=raw size=25 88");
      await key("\x1b[18~", "unit=probe-2 input=raw");
      await key("\x07", "AgentBridge", "▌○ probe-2");
      await key("?", "Ctrl+G", "Ctrl+S", "Ctrl+A");
      await key("\x1b", "AgentBridge");
      await key("\x07", "unit=probe-2 input=gamma");
      await key("delta\r", "unit=probe-2 input=bell-delta");
      await key("\x07", "AgentBridge");
      await key("+", "Agent command");
      await key("probe", "Agent command › probe");
      await key("\r", "probe-3");
      tty.write("Q");
      expect(await view.exited).toBe(0);
    } finally {
      if (view.exitCode === null) view.kill();
      tty.close();
    }

    const expected = ["probe", "probe-2", "probe-3"];
    expect(sessions(room.dir)).toHaveLength(3);
    expect(names(JSON.parse(await command("start", "--detach")))).toEqual(expected);
    expect(await command("stop")).toContain("Stopped 3");
    expect(sessions(room.dir)).toHaveLength(0);
    expect(names(JSON.parse(await command("start", "--detach")))).toEqual(expected);
  }, 20000);

  test("a named room remembers minimum client counts, restores missing peers and keeps explicit additions", async () => {
    stubInteractiveClients();
    env.AGENTBRIDGE_SAFE = "0";
    const lineup = ["claude", "codex", "agy", "agy"];
    const expected = ["claude", "codex", "agy", "agy-2"];
    const start = async (...clients: string[]) => JSON.parse(await command("start", "--room", "potato", ...clients, "--detach"));
    const first = await start("claude", "codex", "agy");
    expect(first.room).toBe("potato");
    expect(names(first)).toEqual(["claude", "codex", "agy"]);
    await waitFor(() => existsSync(join(dir, "claude.starts")), "first client");
    expect(nativeArgs("claude")).toContain("--dangerously-skip-permissions");
    const room = listWorkspaces(root)[0];
    const pids = () => sessions(room.dir).map(s => s.pid).sort();
    const initial = pids();
    const retries = await Promise.all([start(...lineup), start(...lineup)]);
    for (const result of retries) expect(names(result)).toEqual(expected);
    const original = pids();
    expect(original).toHaveLength(4);
    expect(original.filter(pid => initial.includes(pid))).toEqual(initial);
    await command("team", "--room", "potato", "goal", "Prepare a handoff");
    await expect(start("--goal", "Change an active goal")).rejects.toThrow("This room is active");
    writeFileSync(join(first.cwd, "progress.txt"), "Checked");
    expect(names(await start())).toEqual(expected);
    expect(names(await start(...lineup))).toEqual(expected);
    expect(names(await start("agy"))).toEqual(expected);
    expect(pids()).toEqual(original);

    const missing = sessions(room.dir).find(record => record.id === "agy-2")!;
    await stopSessions(room.dir, [missing]);
    expect(names(await start(...lineup))).toEqual(expected);
    expect(pids().filter(pid => original.includes(pid))).toEqual(original.filter(pid => pid !== missing.pid));
    const added = JSON.parse(await command("add", "--room", "potato", "agy"));
    const extended = [...expected, "agy-3"];
    expect(names(added)).toEqual(extended);
    expect(names(await start(...lineup))).toEqual(extended);
    expect(await command("stop", "--room", "potato")).toContain("Stopped 5");
    expect(pids()).toHaveLength(0);

    delete env.AGENTBRIDGE_SAFE;
    rmSync(join(dir, "claude.starts"));
    // The stub never saved this room's Claude chat. An unrelated recent one is not a match.
    transcript(".claude", "projects", encodeClaudeProjectDir(first.cwd), crypto.randomUUID() + ".jsonl");
    const reopened = await start();
    expect(names(reopened)).toEqual(extended);
    expect(reopened.cwd).toBe(first.cwd);
    expect(reopened.goal).toBe("Prepare a handoff");
    expect(reopened.driver).toBeNull();
    expect(readFileSync(join(reopened.cwd, "progress.txt"), "utf8")).toBe("Checked");
    await waitFor(() => existsSync(join(dir, "claude.starts")), "reopened client");
    expect(nativeArgs("claude")).not.toContain("--dangerously-skip-permissions");
    expect(nativeArgs("claude")).not.toContain("--resume");
    expect(nativeArgs("claude")).not.toContain("--continue");
    expect(nativeArgs("claude")).not.toContain("--last");
    await command("stop", "--room", "potato");
    expect(names(await start(...lineup, "agy"))).toEqual(extended);
  }, 20000);

  test("--save seeds new rooms while existing rooms retain independent lineups", async () => {
    stubInteractiveClients();
    async function launchAndStop(room: string, ...clients: string[]) {
      const status = JSON.parse(await command("start", "--room", room, ...clients, "--detach"));
      await command("stop", "--room", room);
      return names(status);
    }
    expect(await launchAndStop("seed", "agy", "agy", "--save")).toEqual(["agy", "agy-2"]);
    expect(await launchAndStop("inherited")).toEqual(["agy", "agy-2"]);
    expect(await launchAndStop("custom", "probe")).toEqual(["probe"]);
    expect(await launchAndStop("replacement", "claude", "--save")).toEqual(["claude"]);
    expect(await launchAndStop("new")).toEqual(["claude"]);
    expect(await launchAndStop("custom")).toEqual(["probe"]);
    expect(await launchAndStop("inherited")).toEqual(["agy", "agy-2"]);
  }, 20000);

  test("a reused PID after a restart cannot keep a vanished terminal in the room", async () => {
    await command("start", "probe", "--detach");
    const room = listWorkspaces(root)[0];
    await command("stop");
    const store = new TeamStore(room.dir);
    try {
      const stale = store.join("probe");
      writeFileSync(join(room.dir, "terminals", stale.session + ".json"), JSON.stringify({
        id: "probe", pid: process.pid, socket: "/tmp/abg-" + crypto.randomUUID().replaceAll("-", "") + "/pty", mode: "terminal",
      }));
      const result = JSON.parse(await command("start", "--detach"));
      expect(names(result)).toEqual(["probe"]);
      expect(sessions(room.dir)).toHaveLength(1);
      expect(sessions(room.dir)[0].pid).not.toBe(process.pid);
      expect(sessions(room.dir)[0].recovery).toBe("fresh");
    } finally { store.close(); }
  });

  for (const saved of [true, false]) {
    test("after Ctrl+C, Claude " + (saved ? "resumes its exact chat" : "waits for first use without a transcript")
      + " while its peer stays live", async () => {
      stubInteractiveClients("trap 'exit 130' INT");
      const { cwd } = JSON.parse(await command("start", "claude", "probe", "--detach"));
      const room = listWorkspaces(root)[0];
      const peer = sessions(room.dir).find(session => session.id === "probe")!;
      const { click, visible, tty, detach, dispose } = attachDashboard();
      const started = join(dir, "claude.starts");
      let id: string;
      try {
        await click("Enter Open");
        await visible("ready-claude");
        const args = nativeArgs("claude");
        expect(args).toContain("--session-id");
        id = args[args.indexOf("--session-id") + 1];
        if (saved) transcript(".claude", "projects", encodeClaudeProjectDir(cwd), id + ".jsonl");
        tty.write("\x03");
        await visible("Q Detach");
        await detach();
      } finally { dispose(); }
      expect(sessions(room.dir)).toEqual([peer]);
      rmSync(started);
      await command("start", "--detach");
      const current = sessions(room.dir);
      expect(current).toContainEqual(peer);
      const claude = current.find(session => session.id === "claude")!;
      expect(claude.recovery).toBe(saved ? "resume" : "fresh");
      if (saved) {
        await waitFor(() => existsSync(started), "Claude resume");
        expect(nativeArgs("claude").slice(-2)).toEqual(["--resume", id]);
      } else {
        expect(existsSync(started)).toBeFalse();
        const socket = attach(claude, () => {}, () => {}, 90, 25);
        try {
          await waitFor(() => existsSync(started), "Claude first use");
          const args = nativeArgs("claude");
          expect(args.at(-2)).toBe("--session-id");
          expect(args).not.toContain(id);
          expect(args).not.toContain("--resume");
        } finally { socket.destroy(); }
      }
    }, 15000);
  }

  test("the foreground Claude exit hook saves the final branch and ignores child and intermediate exits", async () => {
    const final = crypto.randomUUID();
    const other = crypto.randomUUID();
    // The client is deferred so the terminal record predates its native PID.
    stubInteractiveClients(`
if [[ " $* " != *" --resume "* ]]; then
  hook=$("${process.execPath}" -e '
    const args = process.argv;
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    const end = settings.hooks.SessionEnd[0];
    if (!new RegExp(end.matcher).test("other")) process.exit(1);
    console.log(end.hooks[0].command);
  ' -- "$@") || exit 1
  on_exit() {
    /bin/sh -c "$hook" <<< '{"hook_event_name":"SessionEnd","reason":"other","session_id":"${final}"}'
    /bin/sh -c "$hook" <<< '{"hook_event_name":"SessionEnd","reason":"resume","session_id":"${other}"}'
    /bin/sh -c "$hook" <<< '{"hook_event_name":"SessionEnd","reason":"other","agent_id":"child","session_id":"${other}"}'
    ( /bin/sh -c "$hook" <<< '{"hook_event_name":"SessionEnd","reason":"other","session_id":"${other}"}'; exit )
    exit
  }
  trap on_exit TERM
fi`);
    const { cwd } = JSON.parse(await command("start", "probe", "claude", "--detach"));
    const room = listWorkspaces(root)[0];
    const claude = sessions(room.dir).find(s => s.id === "claude")!;
    const viewer = attach(claude, () => {}, () => {}, 90, 25);
    const started = join(dir, "claude.starts");
    try {
      await waitFor(() => existsSync(started), "initial Claude launch");
      for (const id of [final, other]) transcript(".claude", "projects", encodeClaudeProjectDir(cwd), id + ".jsonl");
      await command("stop");
      rmSync(started);
      await command("start", "--detach");
      await waitFor(() => existsSync(started), "resume from exit hook");
      expect(nativeArgs("claude").slice(-2)).toEqual(["--resume", final]);
    } finally { viewer.destroy(); }
  }, 15000);

  test("an explicit Claude session change supersedes the initial chat", async () => {
    const next = crypto.randomUUID();
    stubInteractiveClients(`"${process.execPath}" "$HOME/switch.mjs" "$@" || exit 1`);
    writeFileSync(join(dir, "switch.mjs"), `
const args = process.argv.slice(2);
if (args.includes("--resume")) process.exit();
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
const hook = settings.hooks.SessionStart[0];
if (!new RegExp(hook.matcher).test("clear")) throw Error("No clear hook");
const input = JSON.stringify({source:"clear",session_id:"${next}"});
const result = Bun.spawnSync(["/bin/sh", "-c", hook.hooks[0].command], { stdin: Buffer.from(input) });
if (result.exitCode || result.stdout.length) throw Error("Unexpected hook result");
`);
    const status = JSON.parse(await command("start", "claude", "--detach"));
    await waitFor(() => existsSync(join(dir, "claude.starts")), "session change");
    const args = nativeArgs("claude");
    for (const id of [args[args.indexOf("--session-id") + 1], next]) {
      transcript(".claude", "projects", encodeClaudeProjectDir(status.cwd), id + ".jsonl");
    }
    await command("stop");
    rmSync(join(dir, "claude.starts"));
    await command("start", "--detach");
    await waitFor(() => existsSync(join(dir, "claude.starts")), "Claude restart");
    expect(nativeArgs("claude").slice(-2)).toEqual(["--resume", next]);
  }, 10000);

  test("repeated interactive clients resume their own exact conversations without replaying the goal", async () => {
    const ids: Record<string, string> = {};
    for (const unit of ["codex", "codex-2", "agy", "agy-2"]) {
      const id = ids[unit] = crypto.randomUUID();
      if (unit.startsWith("codex")) writeFileSync(transcript(".codex", "sessions", `rollout-${id}.jsonl`), codexTurn("workspace-write"));
      else transcript(".gemini", "antigravity-cli", "conversations", id + ".pb");
    }

    // Exercise the supplied MCP config and title command from the native client's own environment.
    stubInteractiveClients(`"${process.execPath}" "$HOME/capture.mjs" "$@" || exit 1`);
    writeFileSync(join(dir, "capture.mjs"), `
import { Client } from "${import.meta.resolve("@modelcontextprotocol/sdk/client/index.js")}";
import { StdioClientTransport } from "${import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js")}";
const unit = process.env.AGENTBRIDGE_UNIT;
const id = ${JSON.stringify(ids)}[unit];
const args = process.argv.slice(2);
if (!id || args.includes("resume") || args.includes("--conversation")) process.exit();
if (unit.startsWith("codex")) {
  const config = key => {
    const prefix = "mcp_servers.agentbridge_team." + key + "=";
    return JSON.parse(args.find(a => a.startsWith(prefix)).slice(prefix.length));
  };
  const env = Object.fromEntries([...config("env_vars"), "HOME", "PATH"].map(k => [k, process.env[k]]));
  const client = new Client({ name: "codex", version: "test" });
  await client.connect(new StdioClientTransport({ command: config("command"), args: config("args"), env }));
  const result = await client.callTool({ name: "team_status", arguments: {},
    _meta: { sessionId: id, threadId: crypto.randomUUID() } });
  await client.close();
  if (result.isError) throw Error("team_status failed");
} else {
  const { title } = JSON.parse(args[args.indexOf("--settings") + 1]);
  const input = JSON.stringify({ conversation_id: id, cwd: process.cwd() });
  const result = Bun.spawnSync(["/bin/sh", "-c", title.command], { stdin: Buffer.from(input) });
  if (result.exitCode) throw Error(result.stderr.toString());
}
`);
    const initial = JSON.parse(await command("start", "claude", "claude", "codex", "codex", "agy", "agy",
      "--goal", "Audit navigation", "--detach"));
    const units = names(initial);
    expect(units).toHaveLength(6);
    const ready = () => units.every(id => existsSync(join(dir, id + ".starts")));
    await waitFor(ready, "native client capture");
    for (const unit of ["codex", "codex-2"]) expect(nativeArgs(unit)).not.toContain("--no-daemon");
    for (const unit of ["claude", "claude-2"]) {
      const args = nativeArgs(unit);
      expect(args).toContain("--session-id");
      const id = ids[unit] = args[args.indexOf("--session-id") + 1];
      expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
      transcript(".claude", "projects", encodeClaudeProjectDir(initial.cwd), id + ".jsonl");
    }
    expect(new Set(Object.values(ids)).size).toBe(6);
    // Each agy loads the team tools from its own private plugin, bound to its own session.
    const staged = ["agy", "agy-2"].map(unit => {
      const args = nativeArgs(unit);
      const path = join(args[args.indexOf("--add-dir") + 1], ".agents", "plugins", "agentbridge", "mcp_config.json");
      return { path, session: JSON.parse(readFileSync(path, "utf8")).mcpServers.team.env.AGENTBRIDGE_TEAM_SESSION as string };
    });
    expect(new Set(staged.map(plugin => plugin.path)).size).toBe(2);
    expect(new Set(staged.map(plugin => plugin.session)).size).toBe(2);
    const terminals = join(listWorkspaces(root)[0].dir, "terminals");
    for (const plugin of staged) expect(existsSync(join(terminals, plugin.session + ".json"))).toBeTrue();
    await command("add", "agy", "--detach");
    await command("stop");
    await waitFor(() => staged.every(plugin => !existsSync(plugin.path)), "private plugins to be removed");
    for (const unit of units) rmSync(join(dir, unit + ".starts"));
    await command("start", "--detach");
    await waitFor(ready, "all six saved conversations to reopen");
    expect(existsSync(join(dir, "agy-3.starts"))).toBeFalse();
    for (const unit of units) {
      const args = nativeArgs(unit);
      const flag = unit.startsWith("claude") ? "--resume" : unit.startsWith("codex") ? "resume" : "--conversation";
      // agy's team plugin and session settings follow its conversation.
      expect(args.slice(args.indexOf(flag), args.indexOf(flag) + 2)).toEqual([flag, ids[unit]]);
      if (flag === "resume") expect(args).not.toContain("--no-daemon");
      expect(args).not.toContain("--last");
      expect(args).not.toContain("--continue");
      expect(args).not.toContain("-i");
    }
  }, 20000);

  test("a goal designates the first requested client even when peers register first", async () => {
    env.AGENTBRIDGE_SAFE = "0";
    writeFileSync(join(dir, "bin", "agy"), `#!/bin/bash
printf '%s\\n' "$@" > "$HOME/$AGENTBRIDGE_UNIT.args"
while read -r line; do :; done
`, { mode: 0o700 });
    const status = JSON.parse(await command("start", "agy", "agy", "--goal", "Audit UI", "--safe", "--detach"));
    expect(status.driver).toBe("agy");
    const driverArgs = readFileSync(join(dir, "agy.args"), "utf8");
    const peerArgs = readFileSync(join(dir, "agy-2.args"), "utf8");
    expect(driverArgs).toContain("Drive it");
    expect(peerArgs).toContain("Check your inbox");
    expect(driverArgs + peerArgs).not.toContain("--dangerously-skip-permissions");
    await command("add", "agy", "--detach");
    const room = listWorkspaces(root)[0];
    expect(existsSync(join(dir, "agy-3.args"))).toBe(false);
    const added = sessions(room.dir).find(record => record.id === "agy-3")!;
    const socket = attach(added, () => {}, () => {}, 90, 25);
    try {
      await waitFor(() => existsSync(join(dir, "agy-3.args")) && !!readFileSync(join(dir, "agy-3.args"), "utf8"), "new client");
    } finally { socket.destroy(); }
    expect(readFileSync(join(dir, "agy-3.args"), "utf8")).toContain("--dangerously-skip-permissions");
  }, 10000);

  test("opened teammates pick up reviews and follow-ups, then wake their driver without another user request", async () => {
    // All three are native PTY processes in the room. Mimic the foreground
    // Claude hooks and the other clients' interactive composers, without APIs.
    stubInteractiveClients(`exec "${process.execPath}" "$HOME/client.mjs" "$@"`);
    writeFileSync(join(dir, "client.mjs"), String.raw`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const id = process.env.AGENTBRIDGE_UNIT;
const cli = process.env.AGENTBRIDGE_CLI;
const team = (...args) => {
  const result = Bun.spawnSync([process.execPath, cli, "team", ...args]);
  if (result.exitCode) throw Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString());
};
const log = (data) => appendFileSync(process.env.HOME + "/" + id + ".log", data + "\n");
const ready = () => writeFileSync(process.env.HOME + "/" + id + ".ready", "");
if (id === "claude") {
  const settings = JSON.parse(process.argv[process.argv.indexOf("--settings") + 1]);
  team("claim", "Test the review loop");
  const peers = ["codex", "agy"];
  while (!peers.every(p => existsSync(process.env.HOME + "/" + p + ".ready"))) await Bun.sleep(20);
  for (const peer of peers) {
    team("assign", peer, "reviewer", "private-brief");
    team("send", peer, "private-details");
  }
  let replies = 0;
  let event = "SessionStart";
  for (;;) {
    const hook = settings.hooks[event].at(-1).hooks[0];
    if (!hook.asyncRewake || !hook.async) throw Error("missing inbox listener");
    const child = Bun.spawn(["/bin/sh", "-c", hook.command], {
      stdin: Buffer.from(JSON.stringify({ hook_event_name: event })), stderr: "pipe"
    });
    if (await child.exited !== 2) break;
    const prompt = await new Response(child.stderr).text();
    if (!prompt.includes("team_inbox") || prompt.includes("private-")) throw Error("unexpected wake");
    for (const msg of team("inbox")) {
      log(msg.sender);
      if (++replies === 2) team("send", "agy", "private-verification");
    }
    // A woken turn subscribes from its prompt before it ends.
    event = event === "SessionStart" ? "UserPromptSubmit" : event === "UserPromptSubmit" ? "StopFailure" : "Stop";
  }
} else {
  const agy = id === "agy";
  const rule = "─".repeat(90);
  const draw = (value = "") => {
    const prompt = agy ? "> " : "› ";
    const placeholder = agy || value ? "" : "\x1b[2mAsk Codex to do anything\x1b[0m";
    process.stdout.write("\x1b[?2004h\x1b[2J\x1b[H" + rule + "\r\n" + prompt + value + placeholder +
      "\r\n" + rule + "\r\n? for shortcuts\x1b[2;" + (3 + value.length) + "H");
  };
  process.stdin.setRawMode(true);
  let draft = "";
  process.stdin.on("data", chunk => {
    const input = chunk.toString();
    if (input === "\r" && draft) {
      log(draft);
      draft = "";
      const messages = team("inbox");
      if (messages.length) team("send", "claude", "private-review");
      draw();
    } else {
      draft = input.replace("\x1b[200~", "").replace("\x1b[201~", "");
      setTimeout(() => draw(draft), 320);
    }
  });
  draw();
  ready();
}
`);
    await command("start", "claude", "codex", "agy", "--detach");
    const room = listWorkspaces(root)[0];
    const records = sessions(room.dir);
    const agents = ["codex", "agy"];
    const sockets = agents.map(id => attach(records.find(r => r.id === id)!, () => {}, () => {}, 90, 25));
    const store = new TeamStore(room.dir);
    const log = (id: string) => {
      const file = join(dir, id + ".log");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    };
    try {
      await waitFor(() => log("claude").length === 3, "reviews and follow-up to reach driver", 14000);
      expect(log("claude").sort()).toEqual(["agy", "agy", "codex"]);
      expect(log("codex")).toEqual([expect.stringContaining("team_inbox")]);
      expect(log("agy")).toEqual([expect.stringContaining("team_inbox"), expect.stringContaining("team_inbox")]);
      expect(JSON.stringify(agents.map(log))).not.toContain("private-");
      expect(store.status().units.map(u => u.unread)).toEqual([0, 0, 0]);
    } finally {
      for (const socket of sockets) socket.destroy();
      store.close();
    }
  }, 20000);

  test("unopened interactive peers launch once on assignment, never on a message or resize", async () => {
    stubInteractiveClients();
    env.AGENTBRIDGE_SAFE = "0";
    const peers = ["claude", "codex", "agy-2"];
    const status = JSON.parse(await command("start", "agy", "claude", "codex", "agy", "--detach"));
    expect(status.units.map((unit: { id: string }) => unit.id)).toEqual(["agy", ...peers]);
    await waitFor(() => existsSync(join(dir, "agy.starts")), "first client to launch");
    // The requested bypass covers the team tools. agy loads them from a private plugin.
    expect(nativeArgs("agy")).toEqual(["--dangerously-skip-permissions", "--no-server",
      "--add-dir", expect.stringMatching(/^\/tmp\/abg-[^/]+\/agy$/), "--settings", expect.any(String)]);
    expect(JSON.parse(nativeArgs("agy")[5]).permissions).toEqual({ allow: ["mcp(agentbridge_team/*)"] });
    const plugin = join(nativeArgs("agy")[3], ".agents", "plugins", "agentbridge", "mcp_config.json");
    expect(Object.keys(JSON.parse(readFileSync(plugin, "utf8")).mcpServers.team.env).sort())
      .toEqual(["AGENTBRIDGE_TEAM_DIR", "AGENTBRIDGE_TEAM_SESSION"]);
    const room = listWorkspaces(root)[0];
    const store = new TeamStore(room.dir);
    const driver = store.join("driver");
    try {
      store.claim(driver.session, "private-goal");
      for (const id of peers) {
        const peer = sessions(room.dir).find(session => session.id === id)!;
        expect(peer.mode).toBe("terminal");
        resize(peer, 81, 24);
        store.send(driver.session, id, "private-message");
      }
      await Bun.sleep(650); // Allow a full deferred-launch poll.
      for (const id of peers) {
        expect(existsSync(join(dir, id + ".starts"))).toBe(false);
        store.assign(driver.session, id, "worker", [id + ".ts"], "private-task-" + id);
      }
      await waitFor(() => peers.every(id => existsSync(join(dir, id + ".starts"))), "assigned peers to launch");
      for (const id of peers) {
        const args = nativeArgs(id);
        const prompt = args.at(-1)!;
        expect(prompt).toContain("team_inbox");
        // agy keeps a shell fallback for when its team tools are missing.
        expect(prompt.includes("abg team inbox")).toBe(id === "agy-2");
        expect(prompt).toContain("Reviews are read-only");
        if (id === "agy-2") {
          expect(args).toEqual(["--dangerously-skip-permissions", "--no-server",
            "--add-dir", expect.any(String), "--settings", expect.any(String), "-i", prompt]);
        }
        expect(args.join(" ")).not.toContain("private-");
        expect(args).toContain(id === "codex" ? "--yolo" : "--dangerously-skip-permissions");
        store.assign(driver.session, id, "reviewer", [], "private-reassignment");
      }
      await Bun.sleep(650);
      for (const id of peers) {
        expect(readFileSync(join(dir, id + ".starts"), "utf8")).toMatch(/^\d+\n$/);
        expect(existsSync(join(dir, id + ".input"))).toBe(false);
      }
    } finally {
      store.leave(driver.session);
      store.close();
    }
  }, 15000);

  test("the dashboard shows the selected agent's screen without opening, resizing or starting it", async () => {
    stubInteractiveClients('for i in $(seq 1 60); do echo "line-$i-end"; done');
    await command("start", "claude", "codex", "--detach");
    const { dir: room } = listWorkspaces(root)[0];
    const [first, second] = ["claude", "codex"].map(id => sessions(room).find(s => s.id === id)!);
    await waitFor(() => existsSync(join(dir, "claude.starts")), "client output");
    let seen: string[] = [];
    for (let i = 0; i < 100 && seen.at(-1) !== "ready-claude"; i++) {
      seen = await peek(first, 20);
      await Bun.sleep(20);
    }
    expect(seen).toHaveLength(20);
    expect(seen.slice(-2)).toEqual(["line-60-end", "ready-claude"]);
    // An unopened agent has nothing to show and stays unopened.
    expect(await peek(second, 20)).toEqual([]);
    expect(await peek({ ...first, socket: first.socket + "-gone" }, 20)).toEqual([]);
    const { lines, click, visible, tty, detach, dispose } = attachDashboard();
    try {
      await visible("Enter to open");
      await waitFor(() => lines().some(line => line.includes("ready-claude")), "terminal view");
      await visible("Q Detach");
      await click("◌ codex");
      await visible("Not started");
      await waitFor(() => !lines().some(line => line.includes("ready-claude")), "view of the other agent");
      expect(existsSync(join(dir, "codex.starts"))).toBe(false);
      tty.write("\x1b[A");
      // A click on the view opens the terminal behind it.
      await waitFor(() => lines().some(line => line.includes("line-60-end")), "terminal view");
      await click("line-60-end");
      await visible("ready-claude");
      tty.write("\x07");
      await detach();
      expect(readFileSync(join(dir, "claude.starts"), "utf8").trim().split("\n")).toHaveLength(1);
    } finally { dispose(); }
  }, 15000);

  test("a late reply never replaces a newer view of the same agent", async () => {
    stubInteractiveClients();
    await command("start", "claude", "codex", "--detach");
    const { dir: room } = listWorkspaces(root)[0];
    const { socket } = sessions(room).find(session => session.id === "claude")!;
    const terminals = join(room, "terminals");
    const record = readdirSync(terminals).map(file => join(terminals, file))
      .find(file => file.endsWith(".json") && readFileSync(file, "utf8").includes(socket))!;
    const original = readFileSync(record, "utf8");
    const own = mkdtempSync("/tmp/abg-");
    const held: Socket[] = [];
    let hold = true;
    // Stands in for claude's terminal and keeps the first read waiting.
    const server = createServer(client => {
      client.on("error", () => {});
      client.on("data", data => {
        if (!data.toString().startsWith("peek")) return;
        if (hold) { hold = false; held.push(client); }
        else client.end("question 2");
      });
    });
    await new Promise<void>(done => server.listen(join(own, "pty"), done));
    try {
      writeFileSync(record, original.replaceAll(socket, join(own, "pty")));
      for (const late of ["question 1", "no reply"]) {
        hold = true;
        const { lines, tty, visible, detach, dispose } = attachDashboard();
        const shows = (text: string) => lines().some(line => line.includes(text));
        try {
          await visible("Q Detach");
          await waitFor(() => held.length > 0, "first read");
          tty.write("\x1b[B");
          await visible("Starts when you open it");
          tty.write("\x1b[A");
          await waitFor(() => shows("question 2"), "second read");
          if (late === "question 1") held[0].end(late);
          // The first read gives up after a second.
          for (const end = Date.now() + (late === "question 1" ? 300 : 1100); Date.now() < end; await Bun.sleep(10)) {
            expect(shows("question 1")).toBe(false);
            expect(shows("question 2")).toBe(true);
          }
          await detach();
        } finally {
          dispose();
          held.splice(0).forEach(client => client.destroy());
        }
      }
    } finally {
      writeFileSync(record, original);
      server.close();
      rmSync(own, { recursive: true, force: true });
    }
  }, 15000);

  test("a view of a terminal is whole or missing, and never waits for long", async () => {
    const socket = join(dir, "peek.sock");
    const session = { id: "probe", pid: 1, socket, mode: "terminal" as const };
    const lines = Array.from({ length: 13 }, (_, i) => "line-" + i);
    let answer = (_: Socket) => {};
    // Like a real terminal, it reads the question first. Otherwise Bun 1.3 never closes the connection.
    const server = createServer(client => { client.on("error", () => {}); client.once("data", () => answer(client)); });
    await new Promise<void>(done => server.listen(socket, done));
    try {
      answer = client => { client.end(lines.join("\n")); };
      expect(await peek(session, 5)).toEqual(lines.slice(-5));
      answer = client => { client.end(); };
      expect(await peek(session, 5)).toEqual([]);
      // Each piece would restart an idle timeout.
      answer = client => {
        const timer = setInterval(() => client.write("more\n"), 100);
        client.on("close", () => clearInterval(timer));
      };
      const started = performance.now();
      expect(await peek(session, 5)).toEqual([]);
      expect(performance.now() - started).toBeLessThan(2000);
      for (const large of ["x".repeat(3_000_000), "界".repeat(400_000)]) {
        answer = client => { client.end(large); };
        expect(await peek(session, 5)).toEqual([]);
      }
      answer = client => { client.end("界\né"); };
      expect(await peek(session, 5)).toEqual(["界", "é"]);
    } finally { server.close(); }
  });

  test("a pane viewer gets the history that a full-screen viewer leaves out, as deep as it asks", async () => {
    stubInteractiveClients('for i in $(seq 1 60); do echo "line-$i-end"; done');
    await command("start", "agy", "--detach");
    const session = sessions(listWorkspaces(root)[0].dir)[0];
    // "legacy" is the dashboard of the build before, which names no depth.
    const screen = async (history?: number | "legacy") => {
      let output = "";
      const onData = (bytes: Buffer) => { output += bytes; };
      const socket = history === "legacy"
        ? createConnection(session.socket).on("data", onData).on("error", () => {})
        : attach(session, onData, () => {}, 90, 25, history);
      if (history === "legacy") socket.write("open 90 25 history\n");
      try {
        await waitFor(() => output.includes("ready-agy"), "terminal screen");
        return output;
      } finally { socket.destroy(); }
    };
    const rows = async (snapshot: string) => {
      const pane = new Terminal({ cols: 90, rows: 25, allowProposedApi: true, scrollback: 1000 });
      try {
        await new Promise<void>(done => pane.write(snapshot, done));
        const view = pane.buffer.active;
        // The view opens on the prompt, with the history above it.
        expect(view.viewportY).toBe(view.baseY);
        const lines = Array.from({ length: view.length }, (_, y) => view.getLine(y)!.translateToString(true));
        return { history: view.baseY, lines: lines.filter(line => /^line-\d+-end$/.test(line)) };
      } finally { pane.dispose(); }
    };
    const numbered = (from: number) => Array.from({ length: 61 - from }, (_, i) => `line-${from + i}-end`);
    // A detached start already runs the first client. Let it finish printing,
    // so that every viewer below gets its lines from a snapshot.
    await waitFor(() => existsSync(join(dir, "agy.starts")), "client output");
    await screen();
    const fullScreen = await screen();
    expect(fullScreen).toContain("line-60-end");
    expect(fullScreen).not.toContain("line-30-end");
    expect(fullScreen).not.toContain("\x1b]7377");
    const whole = await screen(1000);
    const all = await rows(whole);
    expect(all.lines).toEqual(numbered(1));
    expect(all.history).toBeGreaterThan(30);
    // The snapshot ends by saying how many older lines the owner kept back.
    expect(whole.split("ready-agy").at(-1)).toContain(historyEnd(0));
    const part = await screen(10);
    const recent = await rows(part);
    expect(recent.history).toBe(10);
    expect(recent.lines).toEqual(numbered(61 - recent.lines.length));
    expect(recent.lines.length).toBeLessThan(40);
    expect(part).toContain(historyEnd(all.history - 10));
    const legacy = await screen("legacy");
    expect((await rows(legacy)).lines).toEqual(numbered(1));
    expect(legacy).not.toContain("\x1b]7377");
  }, 15000);

  test("opening an unassigned client gives a plain shell and stopping its unopened peer never launches it", async () => {
    stubInteractiveClients();
    await command("start", "probe", "agy", "agy", "--detach");
    const room = listWorkspaces(root)[0];
    const records = sessions(room.dir);
    const unopened = records.find(session => session.id === "agy-2")!;
    let output = "";
    const socket = attach(records.find(session => session.id === "agy")!, bytes => { output += bytes; }, () => {}, 90, 25);
    try {
      await waitFor(() => output.includes("ready-agy"), "opened shell");
      // team_status passes this on, so a watched client can end its turn while
      // it waits. A custom executable checks its inbox for itself.
      expect(Object.fromEntries(records.map(record => [record.id, record.reminders])))
        .toEqual({ probe: false, agy: true, "agy-2": true });
      expect(nativeArgs("agy")).toEqual(["--no-server", "--add-dir", expect.any(String), "--settings", expect.any(String)]);
      // Native permissions apply to the team tools as well.
      expect(JSON.parse(nativeArgs("agy")[4]).permissions).toBeUndefined();
      socket.write("operator input\r");
      await waitFor(() => existsSync(join(dir, "agy.input")) && !!readFileSync(join(dir, "agy.input"), "utf8"), "interactive input");
      expect(readFileSync(join(dir, "agy.input"), "utf8").trim()).toBe("operator input");
      expect(await stopSessions(room.dir, [unopened])).toBe(1);
      expect(sessions(room.dir).map(session => session.id).sort()).toEqual(["agy", "probe"]);
      expect(existsSync(join(dir, "agy-2.starts"))).toBe(false);
    } finally { socket.destroy(); }
  }, 10000);

  test("a failed add rolls back new terminals and preserves the room lineup", async () => {
    stubInteractiveClients();
    await command("start", "probe", "--detach");
    const room = listWorkspaces(root)[0];
    const original = sessions(room.dir);
    expect(original).toHaveLength(1);

    await expect(command("add", "probe", "false", "--detach")).rejects.toThrow(/false exited .*startup/);
    const addedPid = Number(readFileSync(join(dir, "probe-2.pid"), "utf8"));
    expect(addedPid).toBeGreaterThan(1);
    await waitFor(() => !isProcessAlive(addedPid), "rolled-back client to exit");
    expect(sessions(room.dir)).toEqual(original);
    expect(JSON.parse(await command("attach")).units.map((unit: { id: string }) => unit.id)).toEqual(["probe"]);
    await command("stop");
    await command("team", "goal", "Original goal");
    await expect(command("start", "false", "--goal", "New goal", "--detach")).rejects.toThrow(/false exited .*startup/);
    const restarted = JSON.parse(await command("start", "--detach"));
    expect(restarted.goal).toBe("Original goal");
    expect(names(restarted)).toEqual(["probe"]);
  }, 15000);

  test("stopping an active background turn also stops descendants holding its stdout open", async () => {
    const pidFile = join(dir, "child.pid");
    writeFileSync(join(dir, "bin", "claude"), `#!/bin/bash
trap 'wait; exit' TERM
sleep 15 &
echo $! > "$HOME/child.pid"
wait
`, { mode: 0o700 });
    await command("start", "probe", "claude", "--background", "--detach");
    const room = listWorkspaces(root)[0];
    const store = new TeamStore(room.dir);
    const sender = store.join("reviewer");
    try {
      store.send(sender.session, "claude", "Start a turn");
      await waitFor(() => existsSync(pidFile) && !!readFileSync(pidFile, "utf8").trim(), "background descendant");
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(isProcessAlive(pid)).toBe(true);
      expect(await command("stop")).toContain("Stopped 2");
      await waitFor(() => !isProcessAlive(pid), "background descendant to exit");
      expect(sessions(room.dir)).toHaveLength(0);
    } finally {
      store.leave(sender.session);
      store.close();
    }
  }, 15000);

  test("background agy saves the init event before an interrupted large response", async () => {
    const id = crypto.randomUUID();
    transcript(".gemini", "antigravity-cli", "conversations", id + ".pb");
    writeFileSync(join(dir, "bin", "agy"), `#!/bin/bash
printf '%s\\0' "$@" > "$HOME/agy.args"
abg team inbox > "$HOME/last"
printf '{"event":"init",'
sleep 0.1
echo '"conversation_id":"${id}"}'
printf '{"event":"step_update","text_delta":"%100000s"}\\n' a
touch "$HOME/streaming"
sleep 30
`, { mode: 0o700 });
    await command("start", "probe", "agy", "--background", "--detach");
    const room = listWorkspaces(root)[0];
    const store = new TeamStore(room.dir);
    const sender = store.join("sender");
    try {
      store.send(sender.session, "agy", "First task");
      await waitFor(() => existsSync(join(dir, "streaming")), "first agy event");
      expect(nativeArgs("agy")).toContain("stream-json");
      await command("stop");
      rmSync(join(dir, "agy.args"));
      await command("start", "--detach");
      expect(sessions(room.dir).find(s => s.id === "agy")?.recovery).toBe("resume");
      expect(existsSync(join(dir, "agy.args"))).toBeFalse();
      store.send(sender.session, "agy", "Next task");
      await waitFor(() => existsSync(join(dir, "agy.args")) && nativeArgs("agy").includes(id), "agy resume");
      expect(nativeArgs("agy").slice(-2)).toEqual(["--conversation", id]);
    } finally {
      store.leave(sender.session);
      store.close();
    }
  }, 15000);

  test("only a fresh message starts a background turn and resume uses its own exact thread", async () => {
    const thread = crypto.randomUUID();
    transcript(".codex", "sessions", `rollout-${thread}.jsonl`);
    writeFileSync(join(dir, "bin", "codex"), `#!/bin/bash
echo "$@" >> "$HOME/turns"
abg team inbox > "$HOME/last"
echo '{"type":"thread.started","thread_id":"${thread}"}'
`, { mode: 0o700 });
    const status = JSON.parse(await command("start", "probe", "codex", "--background", "--detach"));
    expect(status.units[1].client).toBe("codex");
    const room = listWorkspaces(root)[0];
    const store = new TeamStore(room.dir);
    const sender = store.join("reviewer");
    const last = () => {
      try { return readFileSync(join(dir, "last"), "utf8"); } catch { return ""; }
    };
    try {
      store.send(sender.session, "codex", "one-private-message");
      await waitFor(() => last().includes("one-private-message"), "first turn");
      await Bun.sleep(900);
      store.send(sender.session, "codex", "second-private-message");
      await waitFor(() => last().includes("second-private-message"), "resume turn");
      const turns = readFileSync(join(dir, "turns"), "utf8");
      expect(turns.match(/exec /g)).toHaveLength(2);
      expect(turns).toContain("exec resume " + thread);
      expect(turns).not.toContain("--last");
      expect(turns).not.toContain("private-message");
      await command("stop");
      await command("start", "--detach");
      store.send(sender.session, "codex", "after-restart");
      await waitFor(() => last().includes("after-restart"), "background restart");
      expect(readFileSync(join(dir, "turns"), "utf8").slice(turns.length)).toContain("exec resume " + thread);
    } finally {
      store.leave(sender.session);
      store.close();
    }
  }, 15000);
});
