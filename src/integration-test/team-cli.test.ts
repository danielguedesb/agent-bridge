import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parseRun } from "../cli/team";
import { derivePairId, resolvePair } from "../pair-registry";
import { DIR, SESSION } from "../team/clients";
import { skillList, skillText } from "../team/skills";
import { TeamStore } from "../team/store";
import { TeamConnection } from "../team/tools";
import { planWorkspace } from "../team/workspace";

describe("team CLI", () => {
  let root: string;
  let state: string;
  let cwd: string;
  let env: Record<string, string>;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "abg-cli-")));
    cwd = join(root, "project");
    state = join(root, "state");
    mkdirSync(cwd);
    env = {
      AGENTBRIDGE_BASE_DIR: state,
      HOME: root,
      PATH: [root, dirname(process.execPath), process.env.PATH].join(delimiter),
      CI: "1",
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function invoke(args: string[], extra: Record<string, string> = {}) {
    return spawnSync(process.execPath, [join(import.meta.dir, "..", "cli.ts"), ...args], {
      cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 5000,
    });
  }

  function run(args: string[], extra: Record<string, string> = {}) {
    const result = invoke(args, extra);
    if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr);
    return JSON.parse(result.stdout);
  }

  function initGit() {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
    git("init", "-b", "main");
    git("config", "core.hooksPath", join(root, "unused"));
    git("-c", "user.name=CLI test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "init");
  }

  const printCwd = [process.execPath, "-e", "console.log(JSON.stringify(process.cwd()))"];

  test("native arguments remain intact after the executable", () => {
    expect(parseRun(["--room=fix", "--name", "a", "--in-place", "my-client", "--pair", "mine", "--goal=abc", "--worktree"])).toMatchObject({
      pairFlag: "fix", name: "a", inPlace: true, command: "my-client", native: ["--pair", "mine", "--goal=abc", "--worktree"],
    });
    expect(() => parseRun(["--worktree", "--in-place", "claude"])).toThrow("--worktree");
    expect(() => parseRun(["--base", "HEAD", "--in-place", "claude"])).toThrow("--base");
    expect(() => parseRun(["--goal", "--name", "a"])).toThrow("Missing value");
  });

  test("instruction-only setup needs no harness and preserves Google's own rules", () => {
    const gemini = join(cwd, "GEMINI.md");
    const agents = join(cwd, "AGENTS.md");
    writeFileSync(gemini, "# Local Google rules\n");
    writeFileSync(agents, "# Project rules\n");
    const init = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dir, "..", "cli.ts"), "init", ...args], {
      cwd, env: { ...env, PATH: root }, encoding: "utf8", timeout: 5000,
    });
    expect(init("--help").stdout).toContain("--instructions");
    expect(init("--instruction").status).toBe(1);
    expect(init("--instructions").status).toBe(0);
    expect(readdirSync(cwd).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
    expect(readFileSync(gemini, "utf8")).toBe("# Local Google rules\n");
    const first = readFileSync(agents, "utf8");
    expect(first).toContain("# Project rules");
    expect(first).not.toMatch(/Antigravity|Claude|Codex|classic proxy|\[IMPORTANT\]/);
    expect(first).toContain("abg team inbox");
    expect(init("--instructions").stdout).toContain("AGENTS.md: unchanged");
    expect(readFileSync(agents, "utf8")).toBe(first);
    writeFileSync(agents, "<!-- AgentBridge:start -->\nOrphaned");
    expect(init("--instructions").status).toBe(1);
    expect(readFileSync(agents, "utf8")).toBe("<!-- AgentBridge:start -->\nOrphaned");
  });

  test("run installs instructions in place before execution and preserves user text on repeat launches", () => {
    initGit();
    const agents = join(cwd, "AGENTS.md");
    const prefix = "# Local rules\r\n";
    writeFileSync(agents, prefix + "<!-- AgentBridge:start -->\r\nold\r\n<!-- AgentBridge:end -->\r\n# Footer");
    const probe = [process.execPath, "-e", `
      const files = ["CLAUDE.md", "AGENTS.md"];
      console.log(JSON.stringify(files.map(file => require("node:fs").readFileSync(file, "utf8"))));
    `];
    const first = run(["run", ...probe]);
    for (const text of first) expect(text.match(/<!-- AgentBridge:start -->/g)).toHaveLength(1);
    expect(first[0]).toContain("team_inbox");
    expect(first[1]).toStartWith(prefix);
    expect(first[1]).toEndWith("\r\n# Footer");
    expect(first[1]).not.toContain("\r\nold\r\n");
    const inode = lstatSync(agents).ino;
    expect(run(["run", ...probe])).toEqual(first);
    expect(lstatSync(agents).ino).toBe(inode);
  });

  test("opt-out, plan, attach, stop and team status leave the checkout untouched", () => {
    const probe = [process.execPath, "-e", "console.log(true)"];
    expect(run(["run", "--in-place", "--no-instructions", ...probe])).toBe(true);
    run(["start", "--plan", "agy"]);
    run(["attach"]);
    run(["team"]);
    expect(invoke(["stop"]).status).toBe(0);
    expect(readdirSync(cwd)).toEqual([]);
    expect(parseRun(["agy", "--no-instructions"]).native).toEqual(["--no-instructions"]);
  });

  test.skipIf(process.platform === "win32")("auto-install warns and leaves linked and incompatible instruction files alone", () => {
    const target = join(root, "external.md");
    const agents = join(cwd, "AGENTS.md");
    const claude = join(cwd, "CLAUDE.md");
    writeFileSync(target, "# Personal rules\n");
    symlinkSync(target, agents);
    const binary = Buffer.from([0xff, 0x41]);
    writeFileSync(claude, binary);
    const result = invoke(["run", process.execPath, "-e", "console.log(true)"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("AGENTS.md: skipped");
    expect(result.stderr).toContain("CLAUDE.md: skipped");
    expect(lstatSync(agents).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("# Personal rules\n");
    expect(readFileSync(claude)).toEqual(binary);
  });

  for (const [command, name] of [["start", "main"], ["start", "feature"], ["add", "review"]]) {
    test.skipIf(process.platform === "win32")(`${command} opens ${name} in the current Git checkout with local edits`, () => {
      initGit();
      writeFileSync(join(cwd, "draft"), "unfinished");
      writeFileSync(join(root, "probe"), '#!/bin/sh\n[ "$(cat draft)" = unfinished ] || exit 1\nexec sleep 30\n', { mode: 0o700 });
      const room = name === "main" ? [] : ["--room", name];
      try {
        expect(run([command, ...room, "probe", "--detach"])).toMatchObject({ room: name, cwd });
        expect(existsSync(join(state, "worktrees"))).toBe(false);
      } finally { invoke(["stop", ...room]); }
    });
  }

  test.skipIf(process.platform === "win32")("start --worktree installs only in the isolated checkout and honors opt-out", () => {
    initGit();
    writeFileSync(join(root, "probe"), `#!/bin/sh
for file in CLAUDE.md AGENTS.md; do
  if [ "$EXPECT_RULES" = yes ]; then grep -q team_inbox "$file" || exit 1
  else [ ! -e "$file" ] || exit 1
  fi
done
exec sleep 30
`, { mode: 0o700 });
    for (const install of [true, false]) {
      const name = install ? "main" : "clean";
      try {
        const status = run(["start", "--detach", "--worktree", "--room", name, ...(install ? [] : ["--no-instructions"]), "probe"],
          { EXPECT_RULES: install ? "yes" : "no" });
        expect(status.cwd).not.toBe(cwd);
        for (const file of ["CLAUDE.md", "AGENTS.md"]) {
          expect(existsSync(join(status.cwd, file))).toBe(install);
          expect(existsSync(join(cwd, file))).toBe(false);
        }
      } finally { expect(invoke(["stop", "--room", name]).status).toBe(0); }
    }
  });

  test.skipIf(process.platform === "win32")("preview discovers only installed built-ins and creates no files", () => {
    for (const name of ["agy", "claude"]) {
      writeFileSync(join(root, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    }
    const preview = run(["start", "--plan"], { PATH: root });
    expect(preview).toMatchObject({ name: "main", existing: false, clients: ["claude", "agy"] });
    const selected = run(["start", "agy", "agy", "codex", "--room", "ui", "--save", "--plan"]);
    expect(selected).toMatchObject({ name: "ui", clients: ["agy", "agy", "codex"] });
    expect(existsSync(state)).toBe(false);
  });

  test("team skill needs no room or session and reads by exact name only", () => {
    writeFileSync(join(cwd, "panel"), "unrelated file");
    const sessions: Record<string, string>[] = [{}, { [DIR]: join(root, "gone"), [SESSION]: "offline" }];
    for (const session of sessions) {
      const list = invoke(["team", "skill"], session);
      expect(list).toMatchObject({ status: 0, stderr: "" });
      for (const { name, description } of skillList()) expect(list.stdout).toContain(`${name}\n  ${description}\n`);
      expect(invoke(["team", "skill", "panel"], session)).toMatchObject({ status: 0, stdout: skillText("panel") + "\n" });
      for (const name of ["unknown", "./panel", ""]) {
        const { status, stdout, stderr } = invoke(["team", "skill", name], session);
        expect({ status, stdout }).toEqual({ status: 1, stdout: "" });
        expect(stderr).toContain("No such room skill. Choose one of: panel, proposals, catch-up.");
      }
    }
    expect(invoke(["team", "skill", "panel", "extra"]).stderr).toContain("Usage: abg team skill [NAME]");
    expect(existsSync(state)).toBe(false);
  });

  test("team status sees classic clients working in the same checkout by default", async () => {
    initGit();
    const pair = await resolvePair(state, { cwd, probePorts: false });
    const classic = new TeamConnection(pair.stateDir, "codex", () => {});
    try {
      classic.connect();
      await classic.call("team_claim", { goal: "Review local edits" });
      expect(run(["team"])).toMatchObject({ driver: "codex", goal: "Review local edits" });
    } finally { classic.disconnect(); }
  });

  test("a live classic main pair does not hide a saved lineup in an explicit worktree", async () => {
    initGit();
    const pair = await resolvePair(state, { cwd, probePorts: false });
    const classic = new TeamConnection(pair.stateDir, "codex", () => {});
    const clients = ["agy", "agy", "codex"];
    // This project-level file predates the rename of the initial room.
    mkdirSync(join(state, "lineups"), { recursive: true });
    writeFileSync(join(state, "lineups", derivePairId(cwd, "default") + ".json"), JSON.stringify({ project: cwd, clients }));
    classic.connect();
    try {
      await classic.call("team_claim", { goal: "Classic checkout" });
      const preview = run(["start", "--worktree", "--plan"]);
      expect(preview).toMatchObject({ name: "main", existing: false, branch: "abg/main", clients });
      expect(existsSync(preview.cwd)).toBe(false);
      expect(run(["run", "--worktree", ...printCwd])).toBe(preview.cwd);
      expect(run(["team"])).toMatchObject({ goal: null, driver: null, units: [] });
      expect(() => run(["team", "driver", "codex"])).toThrow();
      expect(await classic.call("team_status")).toMatchObject({ driver: "codex", goal: "Classic checkout" });
    } finally { classic.disconnect(); }
  });

  test("an existing default room remains selected until main exists and keeps its own worktree", () => {
    initGit();
    const previous = run(["run", "--room", "default", "--worktree", ...printCwd]);
    expect(previous).not.toBe(cwd);
    run(["team", "--room", "default", "goal", "Old work"]);
    const old = run(["start", "--plan"]);
    expect(old).toMatchObject({ name: "default", existing: true, cwd: previous });
    expect(run(["team"]).goal).toBe("Old work");
    run(["team", "--room", "main", "goal", "New work"]);
    expect(run(["team"]).goal).toBe("New work");
    cwd = old.cwd;
    expect(run(["team"]).goal).toBe("Old work");
  });

  test("the operator controls the goal and driver while each shell acts as its own session", () => {
    expect(run(["team"])).toMatchObject({ driver: null, units: [] });
    expect(existsSync(state)).toBe(false);
    run(["--pair", "fix", "team", "goal", "Fix checkout"]);
    const dir = planWorkspace(state, cwd, "fix").dir;
    const store = new TeamStore(dir);
    try {
      const first = store.join("agy");
      const second = store.join("agy");
      const a = { [DIR]: dir, [SESSION]: first.session };
      const b = { [DIR]: dir, [SESSION]: second.session };
      expect(run(["team", "claim"], a).driver).toBe("agy");
      // Both agents are asked for their list, the operator isn't. The command
      // in the request answers it, also without items.
      expect([run(["team"], a), run(["team"], b)].map(s => s.capabilitiesRequest)).toEqual(Array(2).fill(expect.stringContaining("abg team capabilities")));
      expect(run(["--pair", "fix", "team"])).not.toHaveProperty("capabilitiesRequest");
      run(["team", "capabilities"], a);
      run(["team", "capabilities", "terminal", "types"], b);
      expect([run(["team"], a), run(["team"], b)].map(s => "capabilitiesRequest" in s)).toEqual([false, false]);
      run(["team", "assign", second.id, "reviewer", "Read the tests", "tests"], a);
      expect(run(["team", "inbox"], b)[0].text).toContain("Read the tests");
      const updated = run(["team", "update", "Done"], b);
      expect(updated).toEqual({ self: second.id, goal: "Fix checkout", driver: first.id, handoff: null });
      expect(run(["team"], b).units[1]).toMatchObject({ status: "Done", files: ["tests"], capabilities: ["terminal", "types"] });
      run(["team", "send", first.id, "--pair"], b);
      expect(run(["team", "inbox"], a)[0].text).toBe("--pair");
      run(["team", "handoff", second.id, "Ready"], a);
      expect(run(["team", "accept"], b).driver).toBe("agy-2");
      expect(() => run(["team", "driver", first.id], a)).toThrow("operator");
      expect(() => run(["team", "goal", "Override"], a)).toThrow("Only the current driver");
      // The driver rewords the goal. Its team keeps the work that it has.
      expect(run(["team", "goal", "Fix checkout and its error text"], b)).toMatchObject({ goal: "Fix checkout and its error text" });
      expect(run(["team"], b)).toMatchObject({ goalUpdate: { by: second.id }, units: [{}, { files: ["tests"] }] });
      expect(() => run(["team", "--room", "elsewhere"], a)).toThrow("own session");
      expect(run(["team", "--room", "fix", "driver", first.id]).driver).toBe("agy");
      store.leave(first.session);
      expect(() => run(["team", "mcp"], a)).toThrow("session ended");
      expect(store.status().units).toHaveLength(1);
    } finally { store.close(); }
    const deleted = join(state, "removed");
    expect(() => run(["team", "mcp"], { [DIR]: deleted, [SESSION]: "stale" })).toThrow("session ended");
    expect(existsSync(deleted)).toBe(false);
  });

  test("an identity that a process inherited outside its room is refused and changes nothing", () => {
    run(["--pair", "fix", "team", "goal", "Fix checkout"]);
    const dir = planWorkspace(state, cwd, "fix").dir;
    const project = cwd;
    const other = join(root, "other-project");
    mkdirSync(other);
    mkdirSync(join(project, "pkg", "deep"), { recursive: true });
    const store = new TeamStore(dir);
    try {
      const driver = store.join("claude");
      const peer = store.join("codex");
      store.claim(driver.session);
      store.send(peer.session, driver.id, "tests passed");
      const slot = randomUUID();
      store.bindConversation(driver.session, slot, project);
      const identity = { [DIR]: dir, [SESSION]: driver.session };
      const before = JSON.stringify(store.status());
      // A background service that the room's client started carries the
      // identity into a session for another project.
      cwd = other;
      for (const args of [
        ["team"], ["team", "inbox"], ["team", "send", peer.id, "work for the other project"], ["team", "update", "Elsewhere"],
        ["team", "capabilities", "anything"], ["team", "assign", peer.id, "worker", "Other work", "src"],
        ["team", "handoff", peer.id, "Take over"], ["team", "claim"], ["team", "goal", "Other goal"],
      ]) {
        const result = invoke(args, identity);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(`inherited the identity of the room in ${project} but runs in ${other}.`);
        expect(result.stderr).toContain("It is not a member of that room, so team tools are off.");
      }
      const hook = (stdin: object) => spawnSync(process.execPath, [join(import.meta.dir, "..", "cli.ts"), "__claude_session"], {
        cwd, env: { ...env, ...identity }, encoding: "utf8", timeout: 5000, input: JSON.stringify(stdin),
      });
      const foreign = randomUUID();
      expect(hook({ hook_event_name: "SessionStart", session_id: foreign }).status).toBe(0);
      expect(store.bindConversation(driver.session, slot, project)).toBeNull();
      // The folder in which a unit's terminal stages a server is for that server only.
      mkdirSync(join(root, "launch", "client"), { recursive: true });
      mkdirSync(join(dir, "terminals"), { recursive: true });
      writeFileSync(join(dir, "terminals", driver.session + ".json"), JSON.stringify({ id: driver.id, socket: join(root, "launch", "pty") }));
      cwd = join(root, "launch", "client");
      const staged = invoke(["team", "inbox"], identity);
      expect(staged.status).toBe(1);
      expect(staged.stderr).toContain(`but runs in ${cwd}.`);
      expect(hook({ hook_event_name: "SessionStart", session_id: foreign }).status).toBe(0);
      expect(store.bindConversation(driver.session, slot, project)).toBeNull();
      expect(JSON.stringify(store.status())).toBe(before);
      expect(store.status(peer.session).units.map(unit => unit.unread)).toEqual([1, 0]);
      // The same identity holds anywhere in the room's checkout.
      cwd = join(project, "pkg", "deep");
      const own = randomUUID();
      expect(hook({ hook_event_name: "SessionStart", session_id: own }).status).toBe(0);
      expect(store.bindConversation(driver.session, slot, project)).toBe(own);
      expect(run(["team"], identity).self).toBe(driver.id);
      expect(run(["team", "inbox"], identity)).toMatchObject([{ sender: peer.id, text: "tests passed" }]);
    } finally {
      cwd = project;
      store.close();
    }
  });

  test.skipIf(process.platform === "win32")("agy uses the checkout's bridge, explicit kickoff only, and the selected workspace", () => {
    initGit();
    writeFileSync(join(root, "agy"), `#!/usr/bin/env bun
const proc = Bun.spawnSync(["abg", "team"]);
if (proc.exitCode) throw new Error(proc.stderr.toString());
const direct = Bun.spawnSync([process.env.AGENTBRIDGE_CLI, "team"]);
if (direct.exitCode || !direct.stdout.equals(proc.stdout)) throw new Error("CLI fallback reached a different room");
console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), roster: JSON.parse(proc.stdout.toString()) }));
`, { mode: 0o700 });
    expect(run(["agy"]).cwd).toBe(cwd);
    const first = run(["run", "--goal", "Review", "agy"]);
    expect(first.cwd).toBe(cwd);
    expect(first.argv[0]).toBe("-i");
    expect(first.argv[1]).toContain("abg team");
    expect(first.roster).toMatchObject({ self: "agy", goal: "Review", driver: "agy" });
    const safe = run(["run", "--goal", "Review", "agy", "--safe"], { AGENTBRIDGE_SAFE: "0" });
    expect(safe.argv).toEqual(first.argv);
    const reopened = run(["agy"]);
    expect(reopened.argv).toEqual([]);
    expect(reopened.roster.goal).toBe("Review");
    const flags = ["--model", "custom", "--mode", "plan"];
    expect(run(["run", "agy", ...flags]).argv).toEqual(flags);
    expect(run(["team"]).units).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("agy and run select the same isolated room with --worktree", () => {
    initGit();
    writeFileSync(join(root, "agy"), `#!/usr/bin/env bun
console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }));
`, { mode: 0o700 });
    const room = ["--room", "isolated", "--worktree"];
    const first = run(["agy", ...room, "--model", "custom"]);
    expect(first.argv).toEqual(["--model", "custom"]);
    expect(first.cwd).not.toBe(cwd);
    expect(run(["run", ...room, "agy"]).cwd).toBe(first.cwd);
    expect(run(["agy", "--room", "isolated"]).cwd).toBe(first.cwd);
  });

  test("run remembers the current Git subdirectory for a named room", () => {
    initGit();
    const project = cwd;
    const nested = join(project, "feature");
    mkdirSync(nested);
    cwd = nested;
    expect(run(["run", "--room", "here", ...printCwd])).toBe(nested);
    cwd = project;
    expect(run(["run", "--room", "here", "--in-place", ...printCwd])).toBe(nested);
    expect(() => run(["run", "--room", "here", "--worktree", ...printCwd])).toThrow("already uses");
  });

  test("run --base creates a worktree and subsequent launches honor its saved location", () => {
    initGit();
    const first = run(["run", "--room", "tests", "--base", "HEAD", ...printCwd]);
    expect(first).not.toBe(cwd);
    expect(first).toBe(planWorkspace(state, cwd, "tests").cwd);
    expect(run(["run", "--room", "tests", ...printCwd])).toBe(first);
    expect(() => run(["team", "--room", "tests", "mcp", "external"])).toThrow("room's workspace");
    cwd = first;
    expect(run(["run", ...printCwd])).toBe(first);
  });

  test("status shares only relevant cross-room scopes and a short task description", () => {
    const operator = (room: string) => ["team", "--room", room];
    run([...operator("here"), "goal", "Edit tests"]);
    run([...operator("elsewhere"), "goal", "Unrelated private objective"]);
    const here = new TeamStore(planWorkspace(state, cwd, "here").dir);
    const there = new TeamStore(planWorkspace(state, cwd, "elsewhere").dir);
    try {
      const local = here.join("claude");
      const remote = there.join("codex");
      const worker = there.join("agy");
      here.claim(local.session);
      there.claim(remote.session);
      here.assign(local.session, local.id, "worker", ["tests/build.ts"], "Fix the build tests");
      there.assign(remote.session, worker.id, "worker", ["tests"], "Review format " + "x".repeat(200));
      there.send(remote.session, worker.id, "private note");
      there.update(worker.session, "private status");
      const status = run(["team"], { [DIR]: here.dir, [SESSION]: local.session });
      expect(status.overlaps).toMatchObject([{
        room: "elsewhere", files: ["tests/build.ts"], details: [{ id: "agy" }],
      }]);
      expect(status.overlaps[0].details[0].task.length).toBe(180);
      expect(JSON.stringify(status)).not.toContain("private");
      expect(JSON.stringify(status)).not.toContain(worker.session);
      expect(run(operator("here")).overlaps).toEqual(status.overlaps);
    } finally {
      here.close();
      there.close();
    }
  });
});
