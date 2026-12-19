import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCollaborationSections } from "../cli/instructions";
import { guardAgentBridgeEnv, inspectAgentBridgeEnv } from "../env-guard";
import { readRegistry, resolvePair } from "../pair-registry";
import { findPairForFlag } from "../pair-resolver";
import { saveTeam, savedTeam } from "../team/lineup";
import { closeRooms } from "../team/room-actions";
import { TeamStore } from "../team/store";
import { TeamConnection } from "../team/tools";
import { checkoutRoot, currentWorkspace, listWorkspaces, openWorkspace, overlaps, planWorkspace, renameRoom, reopenWorkspace } from "../team/workspace";

let root: string;
let project: string;
let state: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agentbridge workspace ")));
  project = join(root, "source");
  state = join(root, "state");
  mkdirSync(project);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", [
    "-c", "user.name=Workspace test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}/unused`, ...args,
  ], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function init(cwd = project, branch = "main") {
  git(cwd, "init", "-b", branch);
  git(cwd, "config", "core.hooksPath", join(root, "unused"));
  writeFileSync(join(cwd, ".gitignore"), "ignored\n");
  for (const path of ["tracked", "shared file", "moved"]) writeFileSync(join(cwd, path), "initial");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "initial");
  return git(cwd, "rev-parse", "HEAD");
}

test("a stale forget confirmation cannot delete a renamed or recreated room", async () => {
  const room = await openWorkspace(state, project, "main");
  const selected = { ...room, sessions: [] };
  await renameRoom(state, room, "release");
  await expect(closeRooms(state, [selected], "forget")).rejects.toThrow("room changed");
  const [renamed] = listWorkspaces(state);
  await closeRooms(state, [{ ...renamed, sessions: [] }], "forget");
  expect(existsSync(room.dir)).toBeFalse();
  const replacement = await openWorkspace(state, project, "main");
  expect(replacement.dir).toBe(room.dir);
  await expect(closeRooms(state, [selected], "forget")).rejects.toThrow("room changed");
  expect(listWorkspaces(state)).toEqual([replacement]);
});

test("forget protects managed worktrees and close preserves the workspace and uncommitted changes", async () => {
  init();
  const room = await openWorkspace(state, project, "release", { worktree: true });
  const draft = join(room.cwd, "draft");
  writeFileSync(draft, "unfinished");
  const selected = { ...room, sessions: [] };
  await expect(closeRooms(state, [selected], "forget")).rejects.toThrow("worktree still exists");
  expect(listWorkspaces(state)).toEqual([room]);
  await closeRooms(state, [selected]);
  expect(planWorkspace(state, project, "release")).toMatchObject({ closed: true, cwd: room.cwd });
  await expect(reopenWorkspace(state, room)).rejects.toThrow("was closed");
  expect(readFileSync(draft, "utf8")).toBe("unfinished");
});

test("external agents block close and forget without losing their sessions", async () => {
  const room = await openWorkspace(state, project, "main");
  const store = new TeamStore(room.dir);
  try {
    const external = store.join("independent");
    const selected = { ...room, sessions: [] };
    for (const action of ["room", "forget"] as const) {
      await expect(closeRooms(state, [selected], action)).rejects.toThrow("external agents");
      expect(listWorkspaces(state)).toEqual([room]);
      expect(store.status(external.session).units[0].id).toBe(external.id);
    }
  } finally { store.close(); }
});

test("an explicit worktree starts from main and leaves the current dirty feature branch alone", async () => {
  const baseline = init();
  git(project, "checkout", "-b", "feature");
  writeFileSync(join(project, "tracked"), "feature");
  git(project, "commit", "-am", "feature");
  writeFileSync(join(project, "tracked"), "unfinished");
  writeFileSync(join(project, "untracked"), "private");
  const plan = planWorkspace(state, project, "main", { worktree: true });
  expect(plan).toMatchObject({
    existing: false, project, dirty: true, sourceBranch: "feature", base: "main",
    commit: baseline, branch: "abg/main",
  });
  expect(existsSync(state)).toBe(false);
  expect(git(project, "branch", "--list", "abg/main")).toBe("");
  const room = await openWorkspace(state, project, "main", { worktree: true });
  expect(room.cwd).toBe(plan.cwd);
  expect(room.dir).toBe(plan.dir);
  expect(room.cwd.startsWith(join(state, "pairs"))).toBe(false);
  expect(git(room.cwd, "branch", "--show-current")).toBe("abg/main");
  expect(readFileSync(join(room.cwd, "tracked"), "utf8")).toBe("initial");
  expect(existsSync(join(room.cwd, "untracked"))).toBe(false);
  expect(git(project, "branch", "--show-current")).toBe("feature");
  expect(readFileSync(join(project, "tracked"), "utf8")).toBe("unfinished");
  expect(currentWorkspace(state, project)).toEqual(room);
});

test("renaming a worktree keeps its branch and saved chats, and releases the name", async () => {
  init();
  const original = await openWorkspace(state, project, "potato", { worktree: true });
  const seat = { id: "agy", mode: "terminal" as const, label: "Parser", command: "agy", chatKey: crypto.randomUUID() };
  // A pre-rename lineup used the creation name instead of a stable ID.
  writeFileSync(join(original.dir, "lineup.json"), JSON.stringify({ project, name: "potato", clients: [seat] }));
  writeFileSync(join(original.cwd, "draft"), "unfinished");
  await renameRoom(state, original, "release");
  const renamed = await openWorkspace(state, original.cwd, "RELEASE");
  expect(renamed).toMatchObject({ ...original, name: "release" });
  expect(currentWorkspace(state, original.cwd)).toEqual(renamed);
  expect(savedTeam(renamed)).toEqual([seat]);
  saveTeam(renamed, [seat]);
  expect(findPairForFlag(state, project, "potato")).toBeNull();
  expect(git(renamed.cwd, "branch", "--show-current")).toBe("abg/potato");
  expect(readFileSync(join(renamed.cwd, "draft"), "utf8")).toBe("unfinished");
  const pair = await resolvePair(state, { pairFlag: "release", cwd: project, probePorts: false });
  expect(pair.stateDir).toBe(original.dir);
  const env = { AGENTBRIDGE_PAIR_NAME: "release", AGENTBRIDGE_PAIR_ID: pair.pairId, AGENTBRIDGE_BASE_DIR: state };
  expect(inspectAgentBridgeEnv({ cwd: project, env }).ok).toBeTrue();
  const inherited = { ...env, AGENTBRIDGE_PAIR_NAME: "potato" };
  expect(guardAgentBridgeEnv({ cwd: project, env: inherited }).action).toBe("fixed");
  expect(inherited).toEqual(env);
  expect(inspectAgentBridgeEnv({ cwd: root, env }).ok).toBeFalse();

  const fresh = await openWorkspace(state, project, "potato", { worktree: true });
  expect(fresh.dir).not.toBe(renamed.dir);
  expect(fresh.cwd).not.toBe(renamed.cwd);
  expect(fresh.branch).toBe("abg/potato-2");
  expect(savedTeam(fresh)).toEqual([]);
  await expect(reopenWorkspace(state, original)).rejects.toThrow("changed");
  expect(await openWorkspace(state, project, "potato")).toEqual(fresh);
  await renameRoom(state, renamed, "ship");
  expect(savedTeam(await openWorkspace(state, project, "ship"))).toEqual([seat]);
  expect(planWorkspace(state, project, "release").existing).toBeFalse();
});

test("renames reject collisions and stale prompts under the registry lock", async () => {
  const a = await openWorkspace(state, project, "one");
  const b = await openWorkspace(state, project, "two");
  await expect(renameRoom(state, a, "TWO")).rejects.toThrow("already in use");
  await expect(renameRoom(state, a, "../bad")).rejects.toThrow();
  await expect(renameRoom(state, a, "--help")).rejects.toThrow();
  const competing = await Promise.allSettled([renameRoom(state, a, "new"), renameRoom(state, b, "NEW")]);
  expect(competing.filter(r => r.status === "fulfilled")).toHaveLength(1);
  const winner = competing[0].status === "fulfilled" ? a : b;
  await expect(renameRoom(state, winner, "stale")).rejects.toThrow("changed");
  expect(planWorkspace(state, project, "new").dir).toBe(winner.dir);
  expect(listWorkspaces(state)).toHaveLength(2);
  const other = join(root, "other");
  mkdirSync(other);
  await renameRoom(state, await openWorkspace(state, other, "one"), "new");
  expect(planWorkspace(state, other, "new").dir).not.toBe(winner.dir);
});

test("managed and classic main clients sharing a registration have independent goals and drivers", async () => {
  init();
  const room = await openWorkspace(state, project, "main", { worktree: true });
  const pair = await resolvePair(state, { cwd: project, probePorts: false });
  expect(room.dir).toBe(pair.stateDir);
  const managed = new TeamStore(room.dir);
  const classic = new TeamConnection(pair.stateDir, "claude", () => {});
  try {
    const worker = managed.join("codex", undefined, "Managed change");
    managed.claim(worker.session);
    classic.connect();
    await classic.call("team_claim", { goal: "Classic change" });
    expect(await classic.call("team_status")).toMatchObject({ driver: "claude", goal: "Classic change" });
    expect(managed.status()).toMatchObject({ driver: "codex", goal: "Managed change" });
    await expect(classic.call("team_send", { to: "codex", text: "Wrong checkout" })).rejects.toThrow("No matching");
    expect(await managed.inbox(worker.session)).toEqual([]);
  } finally {
    classic.disconnect();
    managed.close();
  }
});

test("named rooms, legacy pairs and subdirectories of managed worktrees share one registration", async () => {
  init();
  const legacy = await resolvePair(state, { pairFlag: "Review", cwd: project, probePorts: false });
  const room = await openWorkspace(state, project, "review", { worktree: true });
  expect(room.dir).toBe(legacy.stateDir);
  expect(room.name).toBe("Review");
  expect(currentWorkspace(state, project)).toBeUndefined();
  const nested = join(room.cwd, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "draft"), "keep me");
  expect(currentWorkspace(state, nested)).toEqual(room);
  expect(await openWorkspace(state, nested, "Review")).toEqual(room);
  expect(planWorkspace(state, project, "review").existing).toBe(true);
  expect(readFileSync(join(nested, "draft"), "utf8")).toBe("keep me");
  const other = await openWorkspace(state, nested, "default", { worktree: true });
  expect(other.project).toBe(project);
  expect(currentWorkspace(state, nested)).toEqual(room);
  expect(currentWorkspace(state, project)).toEqual(other);
  expect(listWorkspaces(state)).toEqual([room, other]);
  expect(readRegistry(state).pairs).toHaveLength(2);
});

test("uses a locally known remote default and resolves explicit --base to a fixed commit", async () => {
  const start = init(project, "trunk");
  git(project, "update-ref", "refs/remotes/origin/trunk", start);
  git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  git(project, "checkout", "-b", "main");
  writeFileSync(join(project, "tracked"), "main");
  git(project, "commit", "-am", "main");
  const main = git(project, "rev-parse", "HEAD");
  expect(planWorkspace(state, project, "default", { worktree: true })).toMatchObject({ base: "trunk", commit: start });
  const other = await openWorkspace(state, project, "feature", { base: "main" });
  expect(git(other.cwd, "rev-parse", "HEAD")).toBe(main);
  writeFileSync(join(project, "tracked"), "advanced");
  git(project, "commit", "-am", "advance main");
  expect((await openWorkspace(state, project, "feature")).commit).toBe(main);
  expect(() => planWorkspace(state, project, "feature", { base: "trunk" })).toThrow("already uses");
  expect(() => planWorkspace(state, project, "feature", { inPlace: true })).toThrow("already uses");
});

test("new rooms share the current branch and uncommitted changes without creating Git resources", async () => {
  const start = init(project, "master");
  writeFileSync(join(project, "local"), "unfinished");
  const room = await openWorkspace(state, project, "here");
  const second = await openWorkspace(state, project, "there");
  expect(second.cwd).toBe(project);
  expect(readFileSync(join(second.cwd, "local"), "utf8")).toBe("unfinished");
  expect(overlaps(room, [second])).toEqual([]);
  expect(git(project, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(() => planWorkspace(state, project, "here", { worktree: true })).toThrow("already uses");
  expect(room).toMatchObject({ cwd: project, project, branch: "master", base: null, commit: start });
  expect(await openWorkspace(state, project, "here")).toEqual(room);
  expect(await openWorkspace(state, project, "here", { inPlace: true })).toEqual(room);
  git(project, "checkout", "-b", "feature");
  expect(planWorkspace(state, project, "here").branch).toBe("feature");
  expect((await openWorkspace(state, project, "there")).branch).toBe("feature");
  expect(git(project, "branch", "--list", "abg/*")).toBe("");
});

test("an in-place main room shares its inboxes with classic clients in the same checkout", async () => {
  init();
  const room = await openWorkspace(state, project, "main", { inPlace: true });
  const managed = new TeamStore(room.dir);
  const classic = new TeamConnection(room.dir, "claude", () => {});
  try {
    const worker = managed.join("codex");
    classic.connect();
    await classic.call("team_send", { to: worker.id, text: "Ready" });
    expect(await managed.inbox(worker.session)).toMatchObject([{ sender: "claude", text: "Ready" }]);
  } finally {
    classic.disconnect();
    managed.close();
  }
});

test("non-Git and unborn repositories stay in place without inventing a starting commit", async () => {
  expect(() => planWorkspace(state, project, "isolated", { worktree: true })).toThrow("Git repository");
  const plain = await openWorkspace(state, project, "plain");
  expect(plain).toMatchObject({ project, cwd: project, branch: null, commit: null, base: null });
  expect(() => planWorkspace(state, project, "other", { base: "main" })).toThrow("Git repository");
  git(project, "init", "-b", "main");
  expect(() => planWorkspace(state, project, "isolated", { worktree: true })).toThrow("Git commit");
  const empty = await openWorkspace(state, project, "empty");
  expect(empty).toMatchObject({ project, cwd: project, commit: null, base: null });
  expect(overlaps(empty, [plain])).toEqual([]);
});

test("invalid names, flag-like revisions and conflicting options have no side effects", () => {
  init();
  for (const name of ["", "..", "a..b", "../escape", "/absolute", "sub/dir", "x.lock", ".hidden"]) {
    expect(() => planWorkspace(state, project, name)).toThrow();
  }
  for (const base of ["--help", "missing", ""]) {
    expect(() => planWorkspace(state, project, "review", { base })).toThrow("--base");
  }
  expect(() => planWorkspace(state, project, "review", { worktree: true, inPlace: true })).toThrow("--worktree");
  expect(() => planWorkspace(state, project, "review", { base: "main", inPlace: true })).toThrow("--in-place");
  expect(existsSync(state)).toBe(false);
});

test("does not overwrite existing files or follow a redirected worktree directory", async () => {
  init();
  const plan = planWorkspace(state, project, "review", { worktree: true });
  mkdirSync(plan.cwd, { recursive: true });
  writeFileSync(join(plan.cwd, "mine"), "keep");
  await expect(openWorkspace(state, project, "review", { worktree: true })).rejects.toThrow("overwrite");
  expect(readFileSync(join(plan.cwd, "mine"), "utf8")).toBe("keep");
  const another = join(root, "other");
  mkdirSync(another);
  symlinkSync(project, join(another, "worktrees"), "dir");
  await expect(openWorkspace(another, project, "review", { worktree: true })).rejects.toThrow("overwrite");
  expect(git(project, "branch", "--list", "abg/*")).toBe("");
});

test("an existing branch cannot be reset by a new room", async () => {
  init();
  git(project, "branch", "abg/review");
  await expect(openWorkspace(state, project, "review", { worktree: true })).rejects.toThrow("already exists");
  expect(listWorkspaces(state)).toEqual([]);
});

test("concurrent opens create one registration and preserve the original workspace", async () => {
  init();
  const [a, b, c] = await Promise.all(["review", "review", "review"].map(name => openWorkspace(state, project, name, { worktree: true })));
  expect(a).toEqual(b);
  expect(a).toEqual(c);
  expect(listWorkspaces(state)).toEqual([a]);
  expect(readRegistry(state).pairs).toHaveLength(1);
});

test("overlap includes commits, staged work, moves, unstaged changes and untracked paths in the same project", async () => {
  init();
  const left = await openWorkspace(state, project, "left", { worktree: true });
  const right = await openWorkspace(state, project, "right", { worktree: true });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  init(elsewhere);
  const unrelated = await openWorkspace(state, elsewhere, "left");
  writeFileSync(join(left.cwd, "shared file"), "committed");
  git(left.cwd, "mv", "moved", "renamed");
  git(left.cwd, "commit", "-am", "publish changes");
  for (const { cwd } of [left, right, unrelated]) {
    writeFileSync(join(cwd, "tracked"), "local");
    writeFileSync(join(cwd, "ignored"), "ignored");
    mkdirSync(join(cwd, "new"));
    writeFileSync(join(cwd, "new", "untracked"), "untracked");
  }
  writeFileSync(join(right.cwd, "moved"), "changed");
  writeFileSync(join(right.cwd, "shared file"), "staged");
  git(right.cwd, "add", "shared file");
  expect(overlaps(left, listWorkspaces(state))).toEqual([
    { room: "right", files: ["moved", "new/untracked", "shared file", "tracked"] },
  ]);
});

test("generated instructions alone do not overlap, while explicit scopes and user edits still do", async () => {
  init();
  const left = await openWorkspace(state, project, "left", { worktree: true });
  const right = await openWorkspace(state, project, "right", { worktree: true });
  for (const room of [left, right]) writeCollaborationSections(room.cwd);
  expect(overlaps(left, [right])).toEqual([]);

  const store = new TeamStore(right.dir);
  const other = new TeamStore(left.dir);
  try {
    const driver = store.join("agy");
    store.claim(driver.session, "Review project guidance");
    store.assign(driver.session, driver.id, "worker", ["AGENTS.md", "CLAUDE.md"], "Update instructions");
    expect(overlaps(left, [right])).toEqual([]);

    const agents = join(left.cwd, "AGENTS.md");
    const generated = readFileSync(agents, "utf8");
    writeFileSync(agents, generated.replace("team_status", "custom_tool"));
    expect(overlaps(left, [right])[0]?.files).toEqual(["AGENTS.md"]);
    writeFileSync(agents, generated + "\nKeep the existing API.\n");
    expect(overlaps(left, [right])[0]?.files).toEqual(["AGENTS.md"]);
    git(left.cwd, "add", "AGENTS.md");
    writeFileSync(agents, generated);
    expect(overlaps(left, [right])[0]?.files).toEqual(["AGENTS.md"]);

    const member = other.join("codex");
    other.claim(member.session, "Document conventions");
    other.assign(member.session, member.id, "worker", ["CLAUDE.md"], "Update conventions");
    expect(overlaps(left, [right])).toEqual([{
      room: "right", files: ["AGENTS.md", "CLAUDE.md"], details: [{ id: "agy", task: "Update instructions" }],
    }]);
  } finally {
    other.close();
    store.close();
  }
});

test("generated updates are compared with the original project rules, including line endings", async () => {
  init();
  writeFileSync(join(project, "AGENTS.md"), "# Existing rules");
  writeFileSync(join(project, "CLAUDE.md"),
    "# Project\r\n<!-- AgentBridge:start -->\r\nold\r\n<!-- AgentBridge:end -->\r\nFooter\r\n");
  git(project, "add", "AGENTS.md", "CLAUDE.md");
  git(project, "commit", "-m", "project instructions");
  const left = await openWorkspace(state, project, "left", { worktree: true });
  const right = await openWorkspace(state, project, "right", { worktree: true });
  writeCollaborationSections(left.cwd);
  for (const file of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(join(right.cwd, file), "manual edit");
  expect(overlaps(left, [right])).toEqual([]);

  git(left.cwd, "add", "AGENTS.md");
  git(left.cwd, "commit", "-m", "refresh AgentBridge");
  git(left.cwd, "add", "CLAUDE.md");
  expect(overlaps(left, [right])).toEqual([]);

  const agents = join(left.cwd, "AGENTS.md");
  writeFileSync(agents, readFileSync(agents, "utf8").replace("Existing rules", "Revised rules"));
  rmSync(join(left.cwd, "CLAUDE.md"));
  expect(overlaps(right, [left])).toEqual([{ room: "left", files: ["AGENTS.md", "CLAUDE.md"] }]);
});

test("instruction links and similarly named files in subdirectories remain visible", async () => {
  init();
  const left = await openWorkspace(state, project, "left", { worktree: true });
  const right = await openWorkspace(state, project, "right", { worktree: true });
  writeCollaborationSections(root);
  for (const room of [left, right]) {
    symlinkSync(join(root, "AGENTS.md"), join(room.cwd, "AGENTS.md"));
    mkdirSync(join(room.cwd, "docs"));
    writeCollaborationSections(join(room.cwd, "docs"));
  }
  expect(overlaps(left, [right])).toEqual([{
    room: "right", files: ["AGENTS.md", "docs/AGENTS.md", "docs/CLAUDE.md"],
  }]);
});

test("planned file and directory scopes warn before editing, with only relevant workers included", async () => {
  const left = await openWorkspace(state, project, "left");
  const right = await openWorkspace(state, project, "right");
  const a = new TeamStore(left.dir);
  const b = new TeamStore(right.dir);
  try {
    const driverA = a.join("claude", "driver");
    const driverB = b.join("claude", "driver");
    a.claim(driverA.session, "Implement API");
    b.claim(driverB.session, "Update docs");
    a.assign(driverA.session, "driver", "worker", ["api/", "docs/guide.md", "models-v2"], "Handle endpoints");
    b.join("codex", "review");
    b.assign(driverB.session, "review", "reviewer", ["api"], "Review endpoints");
    a.join("codex", "review");
    a.assign(driverA.session, "review", "reviewer", ["models"], "Review schema");
    b.assign(driverB.session, "driver", "worker", ["models"], "Update schema");
    expect(overlaps(left, [right])).toEqual([]);
    b.join("codex", "docs");
    b.join("agy", "api");
    b.assign(driverB.session, "docs", "worker", ["docs"], "Update guide");
    b.assign(driverB.session, "api", "worker", ["api/v1", "api/v1/notes"], "Update comments");
    const files = ["api/v1", "api/v1/notes", "docs/guide.md"];
    expect(overlaps(left, [right])).toEqual([{
      room: "right", files, details: [{ id: "docs", task: "Update guide" }, { id: "api", task: "Update comments" }],
    }]);
    expect(overlaps(right, [left])).toEqual([{
      room: "left", files, details: [{ id: "driver", task: "Handle endpoints" }],
    }]);
    b.disconnectAll();
    expect(overlaps(left, [right])).toEqual([]);
  } finally {
    a.close();
    b.close();
  }
});

test("an assignment overlaps actual Git edits even when the other room has no assigned worker", async () => {
  init();
  const left = await openWorkspace(state, project, "left", { worktree: true });
  const right = await openWorkspace(state, project, "right", { worktree: true });
  const store = new TeamStore(right.dir);
  try {
    const driver = store.join("agy");
    store.claim(driver.session, "Release");
    store.assign(driver.session, "agy", "worker", ["tracked", "new"], "Prepare release");
    writeFileSync(join(left.cwd, "tracked"), "committed");
    git(left.cwd, "commit", "-am", "change tracked file");
    mkdirSync(join(left.cwd, "new"));
    writeFileSync(join(left.cwd, "new", "file"), "untracked");
    const files = ["new/file", "tracked"];
    expect(overlaps(left, [right])).toEqual([{
      room: "right", files, details: [{ id: "agy", task: "Prepare release" }],
    }]);
    expect(overlaps(right, [left])).toEqual([{ room: "left", files }]);
  } finally {
    store.close();
  }
});

test("rooms started in a subdirectory retain it and compare assignments from the checkout root", async () => {
  init();
  const sub = join(project, "web");
  mkdirSync(sub);
  const a = await openWorkspace(state, sub, "web");
  const b = await openWorkspace(state, project, "release");
  expect(a).toMatchObject({ project, cwd: sub, base: null });
  expect(await openWorkspace(state, project, "web")).toEqual(a);
  const first = new TeamStore(a.dir);
  const second = new TeamStore(b.dir);
  try {
    const driver = first.join("claude", undefined, "Handle input");
    const peer = second.join("codex", undefined, "Review form");
    first.claim(driver.session);
    second.claim(peer.session);
    first.assign(driver.session, driver.id, "worker", ["form.ts"], "Handle input");
    second.assign(peer.session, peer.id, "worker", ["form.ts"], "Check root form");
    expect(overlaps(a, [b])).toEqual([]);
    second.assign(peer.session, peer.id, "worker", ["web/form.ts"], "Update form");
    expect(overlaps(a, [b])).toEqual([{
      room: "release", files: ["web/form.ts"], details: [{ id: "codex", task: "Update form" }],
    }]);
  } finally { first.close(); second.close(); }
  rmSync(sub, { recursive: true });
  symlinkSync(root, sub, "dir");
  await expect(openWorkspace(state, project, "web")).rejects.toThrow("saved working directory");
});

test("a second room in an existing isolated checkout stays there without creating another branch", async () => {
  init();
  const source = await openWorkspace(state, project, "tests", { worktree: true });
  writeFileSync(join(source.cwd, "tracked"), "worktree-only edit");
  git(source.cwd, "commit", "-am", "Worktree only");
  expect(planWorkspace(state, source.cwd, "from-here", { base: "HEAD" })).toMatchObject({
    sourceBranch: source.branch, commit: git(source.cwd, "rev-parse", "HEAD"),
  });
  const peer = await openWorkspace(state, source.cwd, "review");
  expect(peer).toMatchObject({ project, cwd: source.cwd, branch: "abg/tests", base: null });
  expect(() => planWorkspace(state, project, "review", { inPlace: true })).toThrow("already uses");
  expect(await openWorkspace(state, source.cwd, "review", { inPlace: true })).toEqual(peer);
  expect(await openWorkspace(state, project, "review")).toEqual(peer);
  expect(git(project, "branch", "--list", "abg/review")).toBe("");
  expect(currentWorkspace(state, source.cwd)).toEqual(source);
  const classic = new TeamConnection(peer.dir, "claude", () => {});
  try {
    classic.connect();
    await expect(closeRooms(state, [{ ...peer, sessions: [] }], "forget")).rejects.toThrow("classic clients");
    expect(await classic.call("team_status")).toMatchObject({ units: [{ id: "claude" }] });
  } finally { classic.disconnect(); }
});

test.skipIf(process.platform === "win32")("a state directory alias keeps both rooms addressable in one checkout", async () => {
  init();
  const alias = join(root, "alias");
  mkdirSync(state);
  symlinkSync(state, alias, "dir");
  const first = await openWorkspace(alias, project, "isolated", { worktree: true });
  const other = await openWorkspace(alias, first.cwd, "shared");
  expect(listWorkspaces(alias)).toHaveLength(2);
  expect(checkoutRoot(first)).toBe(checkoutRoot(other));
  expect(await openWorkspace(alias, project, "shared")).toEqual(other);
});
