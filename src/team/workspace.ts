import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicWriteJson } from "../atomic-json";
import { AGENTS_MD_SECTION, CLAUDE_MD_SECTION, MARKER_ID } from "../collaboration-content";
import { upsertMarkedSection } from "../marker-section";
import {
  DEFAULT_PAIR_NAME, availablePairId, derivePairId, pairDirPath, readRegistry, resolvePair, validatePairId,
  removePairEntryAndDir, withRegistryLock, writeRegistry,
  type PairEntry,
} from "../pair-registry";
import { findPairForFlag } from "../pair-resolver";
import { isConversationId, TeamStore } from "./store";

export type Workspace = {
  project: string;
  /** Launch directory, which can be a subdirectory of the checkout. */
  cwd: string;
  /** Only present when running in another room's existing worktree. */
  sharedWorktree?: string;
  name: string;
  branch: string | null;
  base: string | null;
  /** Immutable starting revision, even if the source branch subsequently moves. */
  commit: string | null;
  dir: string;
  /** Registry metadata. The same directory can be reused after a room is forgotten. */
  registeredAt?: string;
  closed?: true;
  /** New isolated rooms use a distinct inbox from classic clients in the source checkout. */
  separateTeam?: true;
};

export type WorkspaceOptions = { base?: string; worktree?: boolean; inPlace?: boolean };
type Plan = Workspace & { existing: boolean; dirty: boolean; sourceBranch: string | null };
const FILE = "workspace.json";
const INSTRUCTIONS = { "AGENTS.md": AGENTS_MD_SECTION, "CLAUDE.md": CLAUDE_MD_SECTION };

// Keep planning and overlap checks local. Even a read-only status would
// otherwise refresh the caller's index, and partial clones can fetch on read.
function gitOutput(cwd: string, ...args: string[]): string {
  // A parent Git process can pin a different worktree and index in its
  // environment. Every command here must operate on its own cwd.
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) {
    delete env[key];
  }
  const result = spawnSync("git", args, {
    cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed in ${cwd}`);
  return result.stdout;
}

function git(cwd: string, ...args: string[]): string {
  return gitOutput(cwd, ...args).replace(/\r?\n$/, "");
}

function repoRoot(cwd: string): string | undefined {
  let root: string;
  try {
    root = git(cwd, "rev-parse", "--show-toplevel");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || String(error).includes("not a git repository")) return;
    throw error;
  }
  return realpathSync(root);
}

function symbolicRef(cwd: string, ref: string): string | null {
  try {
    return git(cwd, "symbolic-ref", "--quiet", ref);
  } catch {
    return null;
  }
}

function revision(cwd: string, ref: string): string | null {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  } catch {
    return null;
  }
}

function startingPoint(project: string, requested: string | undefined, sourceBranch: string | null) {
  if (requested !== undefined) {
    const commit = requested && !requested.startsWith("-") && revision(project, requested);
    if (!commit) throw new Error(`Cannot resolve --base ${JSON.stringify(requested)} to a local commit.`);
    return { base: requested, commit };
  }
  const remote = symbolicRef(project, "refs/remotes/origin/HEAD");
  if (remote?.startsWith("refs/remotes/origin/")) {
    const branch = remote.slice("refs/remotes/origin/".length);
    const local = revision(project, `refs/heads/${branch}`);
    if (local) return { base: branch, commit: local };
    const commit = revision(project, remote);
    if (commit) return { base: `origin/${branch}`, commit };
  }
  for (const base of ["main", "master"]) {
    const commit = revision(project, `refs/heads/${base}`);
    if (commit) return { base, commit };
  }
  const commit = revision(project, "HEAD");
  return { base: commit ? sourceBranch ?? "HEAD" : null, commit };
}

// Pair state can be pruned. Keep actual user work in a separate directory.
function worktree(baseDir: string, pairId: string): string {
  return resolve(baseDir, "worktrees", pairId);
}

export function checkoutRoot(room: Workspace) {
  if (room.base === null) return room.sharedWorktree ?? room.project;
  // The state directory can have an alias such as /tmp on macOS. Match the
  // canonical path Git reports for a second room launched inside this tree.
  try { return realpathSync(room.cwd); } catch { return room.cwd; }
}

/**
 * A unit's identity travels in its environment, which every later process
 * inherits. That includes a client's background service, which goes on to
 * start sessions for other projects. Honor an identity only inside its room's
 * checkout. A team server passes its session, because a client may run it
 * from the unit's launch folder. Returns why this process is not a member,
 * or nothing.
 */
export function strayIdentity(dir: string, session?: string, cwd?: string) {
  const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const inside = (root: string, path: string) => {
    const below = relative(root, path);
    return !isAbsolute(below) && below !== ".." && !below.startsWith(".." + sep);
  };
  let root: string;
  let here: string;
  try {
    const room: Workspace = JSON.parse(readFileSync(join(dir, FILE), "utf8"));
    if (typeof room.cwd !== "string" || typeof room.project !== "string") return;
    root = real(checkoutRoot(room));
    here = real(cwd ?? process.cwd());
  } catch {
    // A manual or classic state directory records no checkout to compare with.
    // Neither does a record that this build cannot read: another build may
    // have written it, and its units must keep working.
    return;
  }
  if (inside(root, here)) return;
  if (isConversationId(session)) {
    try {
      // A client can run the team server from the folder in which the unit's
      // terminal staged it, outside the checkout.
      const { socket } = JSON.parse(readFileSync(join(dir, "terminals", session + ".json"), "utf8"));
      if (typeof socket === "string" && inside(real(dirname(socket)), here)) return;
    } catch { /* No terminal of this room owns the session. */ }
  }
  return `This session inherited the identity of the room in ${root} but runs in ${here}. `
    + "It is not a member of that room, so team tools are off. Work independently. "
    + "Only the operator can add this session to a room, with 'abg start' or 'abg run <client>'.";
}

export function currentBranch(cwd: string) {
  return symbolicRef(cwd, "HEAD")?.replace(/^refs\/heads\//, "") ?? null;
}

function validDirectory(room: Workspace, baseDir: string, pairId: string) {
  if (typeof room.cwd !== "string" || resolve(room.cwd) !== room.cwd) return false;
  if (room.base !== null) return !room.sharedWorktree && room.cwd === worktree(baseDir, pairId);
  if (room.sharedWorktree !== undefined && (typeof room.sharedWorktree !== "string" ||
      dirname(room.sharedWorktree) !== join(realpathSync(baseDir), "worktrees"))) return false;
  const root = checkoutRoot(room);
  return room.cwd === root || room.cwd.startsWith(root + sep);
}

function readWorkspace(baseDir: string, entry: PairEntry): Workspace | undefined {
  const dir = pairDirPath(baseDir, entry.pairId);
  const path = join(dir, FILE);
  let room: Workspace;
  try {
    room = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`Cannot read workspace metadata at ${path}`, { cause: error });
  }
  if (!room || room.project !== entry.cwd || room.dir !== dir ||
      !validDirectory(room, baseDir, entry.pairId) ||
      typeof room.name !== "string" || (!entry.scopedId && entry.name && room.name !== entry.name) ||
      (room.base !== null && typeof room.base !== "string") ||
      (room.branch !== null && typeof room.branch !== "string") ||
      (room.commit !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(room.commit))) {
    throw new Error(`Invalid workspace metadata in ${path}`);
  }
  // workspace.json describes the checkout at creation. The registry owns the
  // current name so renames can be committed in one atomic write.
  return { ...room, name: entry.name ?? room.name, registeredAt: entry.createdAt, closed: entry.closed };
}

export function refreshWorkspace(base: string, room: Workspace) {
  const entry = readRegistry(base).pairs.find(p => pairDirPath(base, p.pairId) === room.dir);
  return entry && readWorkspace(base, entry);
}

export function listWorkspaces(baseDir: string): Workspace[] {
  const base = resolve(baseDir);
  return readRegistry(base).pairs.flatMap(entry => readWorkspace(base, entry) ?? []);
}

export function checkRegistration(base: string, room: Workspace, entries = readRegistry(base).pairs) {
  const entry = entries.find(p => pairDirPath(base, p.pairId) === room.dir);
  const saved = entry && readWorkspace(base, entry);
  if (!entry || !saved || entry.createdAt !== room.registeredAt || entry.cwd !== room.project || saved.name !== room.name) {
    throw new Error("That room changed. Select it again.");
  }
  if (entry.closed && !room.closed) throw new Error("That room was closed. Reopen it with abg start.");
  return { entry, saved };
}

/** Publish a whole project's sidebar change in one registry write. */
export function setRoomsClosed(base: string, rooms: Workspace[], closed: boolean) {
  return withRegistryLock(base, () => {
    const registry = readRegistry(base);
    for (const room of rooms) {
      const { entry } = checkRegistration(base, room, registry.pairs);
      if (closed) entry.closed = true;
      else delete entry.closed;
    }
    writeRegistry(base, registry);
  });
}

export function checkForget(base: string, room: Workspace) {
  if (existsSync(worktree(base, basename(room.dir)))) {
    throw new Error("Room worktree still exists. Close the room or remove its Git worktree first.");
  }
  // A second room inside an existing worktree can share its state directory
  // with independent classic clients in the source checkout.
  if (room.separateTeam) {
    const classic = TeamStore.existing(room.dir, { classic: true });
    try {
      if (classic?.status().units.length) throw new Error("Stop the classic clients before forgetting this room.");
    } finally { classic?.close(); }
  }
}

export async function forgetWorkspace(base: string, room: Workspace) {
  const { keptLive } = await removePairEntryAndDir(base, basename(room.dir), registry => {
    const { saved } = checkRegistration(base, room, registry.pairs);
    checkForget(base, saved);
  });
  if (keptLive) throw new Error("This room is still active. Stop its other clients before forgetting it.");
}

function managedRoom(rooms: Workspace[], root: string): Workspace | undefined {
  return rooms.find(r => r.base !== null && existsSync(r.cwd) && realpathSync(r.cwd) === root);
}

export function currentWorkspace(baseDir: string, cwd: string): Workspace | undefined {
  const root = repoRoot(cwd) ?? realpathSync(cwd);
  const rooms = listWorkspaces(baseDir);
  const managed = managedRoom(rooms, root);
  if (managed) return managed;
  const source = rooms.filter(r => r.project === root);
  const inPlace = source.filter(r => checkoutRoot(r) === root);
  return source.find(r => r.name.toLowerCase() === DEFAULT_PAIR_NAME)
    ?? source.find(r => r.name.toLowerCase() === "default")
    ?? (inPlace.length === 1 ? inPlace[0] : undefined);
}

export function roomName(baseDir: string, cwd: string, requested?: string) {
  return requested ?? currentWorkspace(baseDir, cwd)?.name ?? DEFAULT_PAIR_NAME;
}

/** A prospective worktree has no units yet, even if its classic pair is live. */
export function plannedTeam(plan: Plan) {
  return !plan.existing && plan.separateTeam ? null : TeamStore.existing(plan.dir);
}

function checkOptions(room: Workspace, opts: WorkspaceOptions, cwd: string) {
  if ((opts.inPlace && checkoutRoot(room) !== (repoRoot(cwd) ?? realpathSync(cwd))) || (opts.worktree && room.base === null)
      || (opts.base !== undefined && room.base !== opts.base)) {
    throw new Error(`Room "${room.name}" already uses ${room.cwd}. Choose another name to change its workspace.`);
  }
}

function gitDirectory(cwd: string): string {
  return realpathSync(resolve(cwd, git(cwd, "rev-parse", "--git-common-dir")));
}

function isManagedTree(room: Workspace) {
  return existsSync(room.cwd) &&
    !lstatSync(room.cwd).isSymbolicLink() &&
    repoRoot(room.cwd) === realpathSync(room.cwd) &&
    symbolicRef(room.cwd, "HEAD") === `refs/heads/${room.branch}` &&
    gitDirectory(room.cwd) === gitDirectory(room.project);
}

function validateRoomName(name: string) {
  validatePairId(name);
  if (name.trim() !== name || name.startsWith(".") || name.startsWith("--") || name.includes("..") || name.endsWith(".lock")) {
    throw new Error(`Invalid room name: ${JSON.stringify(name)}`);
  }
}

export async function renameRoom(baseDir: string, selected: Workspace, name: string) {
  validateRoomName(name);
  const root = resolve(baseDir);
  return withRegistryLock(root, () => {
    const registry = readRegistry(root);
    const { entry } = checkRegistration(root, selected, registry.pairs);
    const taken = findPairForFlag(root, selected.project, name, registry.pairs);
    if (taken && taken !== entry) throw new Error("That room name is already in use.");
    if (entry.name === name) return;
    entry.name = name;
    entry.scopedId = derivePairId(selected.project, name);
    writeRegistry(root, registry);
  });
}

/** Preview without claiming a pair, writing metadata, or changing the checkout. */
export function planWorkspace(baseDir: string, cwd: string, name: string, opts: WorkspaceOptions = {}): Plan {
  validateRoomName(name);
  const isolated = !!opts.worktree || opts.base !== undefined;
  if (opts.inPlace && isolated) throw new Error("Cannot combine --in-place with --worktree or --base.");
  const root = resolve(baseDir);
  const top = repoRoot(cwd);
  const project = top ? managedRoom(listWorkspaces(root), top)?.project ?? top : realpathSync(cwd);
  const { pairs } = readRegistry(root);
  const entry = findPairForFlag(root, project, name, pairs);
  const pairId = entry?.pairId ?? availablePairId(pairs, derivePairId(project, name));
  const dir = pairDirPath(root, pairId);
  const saved = entry && readWorkspace(root, entry);
  const source = saved ? checkoutRoot(saved) : top ?? project;
  const sourceBranch = top ? currentBranch(source) : null;
  const dirty = !!top && existsSync(source) && !!git(source, "status", "--porcelain", "--untracked-files=normal");
  if (saved) {
    checkOptions(saved, opts, cwd);
    if (saved.base === null) saved.branch = sourceBranch;
    return { ...saved, dirty, sourceBranch, existing: true };
  }
  if (isolated && !top) throw new Error("--worktree and --base require a Git repository.");
  const start = isolated
    ? startingPoint(source, opts.base, sourceBranch)
    : { base: null, commit: top ? revision(source, "HEAD") : null };
  if (isolated && !start.commit) throw new Error("A new worktree requires a Git commit.");
  const roomName = entry?.name ?? name;
  let branch = sourceBranch;
  if (isolated) {
    const used = new Set(listWorkspaces(root).filter(r => r.project === project && r.base).map(r => r.branch?.toLowerCase()));
    branch = `abg/${roomName}`;
    for (let n = 2; used.has(branch.toLowerCase()); n++) branch = `abg/${roomName}-${n}`;
  }
  return {
    project, name: roomName, dir, ...start, dirty, sourceBranch, existing: false,
    ...(isolated ? { separateTeam: true as const } : {}),
    ...(!isolated && top && top !== project ? { sharedWorktree: top, separateTeam: true as const } : {}),
    cwd: isolated ? worktree(root, pairId) : realpathSync(cwd),
    branch,
  };
}

function checkCheckout(saved: Workspace) {
  if (saved.base !== null && !isManagedTree(saved)) {
    throw new Error(`Expected room "${saved.name}" at ${saved.cwd} on branch ${saved.branch}. Restore it before reopening.`);
  }
  if (saved.base === null) {
    const checkout = checkoutRoot(saved);
    if (!existsSync(saved.cwd) || realpathSync(saved.cwd) !== saved.cwd ||
        (saved.cwd !== saved.project && repoRoot(saved.cwd) !== checkout) ||
        (saved.sharedWorktree && gitDirectory(checkout) !== gitDirectory(saved.project))) {
      throw new Error(`Restore the saved working directory for "${saved.name}" at ${saved.cwd} before reopening.`);
    }
    saved.branch = currentBranch(checkout);
  }
  return saved;
}

// A dashboard prompt can outlive a rename. Never create a room or attach to a
// different team that has since claimed the selected name.
export function reopenWorkspace(base: string, selected: Workspace) {
  return withRegistryLock(base, () => {
    return checkCheckout(checkRegistration(base, selected).saved);
  });
}

export async function openWorkspace(baseDir: string, cwd: string, name: string, opts: WorkspaceOptions = {}): Promise<Workspace> {
  const root = resolve(baseDir);
  const { existing, dirty, sourceBranch, ...plan } = planWorkspace(root, cwd, name, opts);
  if (existing) return reopenWorkspace(root, plan);
  const pair = await resolvePair(root, { pairFlag: name, cwd: plan.project, probePorts: false });
  return withRegistryLock(root, () => {
    const entry = readRegistry(root).pairs.find(p => p.pairId === pair.pairId);
    if (!entry || entry.cwd !== plan.project || pair.stateDir !== plan.dir || (entry.name && entry.name.toLowerCase() !== plan.name.toLowerCase())) {
      throw new Error("Room registration changed. Retry opening the room.");
    }
    const saved = readWorkspace(root, entry);
    if (saved) {
      checkOptions(saved, opts, cwd);
      return checkCheckout(saved);
    }
    if (plan.base !== null) {
      const parent = join(root, "worktrees");
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink() || lstatSync(plan.cwd, { throwIfNoEntry: false })) {
        throw new Error(`Refusing to overwrite an existing workspace at ${plan.cwd}.`);
      }
      git(plan.project, "worktree", "add", "-b", plan.branch!, "--", plan.cwd, plan.commit!);
    }
    atomicWriteJson(join(plan.dir, FILE), plan, { fsync: true, mode: 0o600 });
    return { ...plan, registeredAt: entry.createdAt };
  });
}

// Suppress only the exact file that room setup would have generated from the
// starting revision. Missing, unreadable, malformed or linked files stay visible.
function generatedOnly(cwd: string, commit: string, name: string, section: string, added: boolean): boolean {
  try {
    const path = join(cwd, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) return false;
    const entry = added ? "" : git(cwd, "ls-tree", commit, "--", name);
    const mode = entry ? entry.split(" ", 1)[0] : "100644";
    if (mode !== (stat.mode & 0o111 ? "100755" : "100644")) return false;
    // cat-file must preserve the original trailing newline, including CRLF.
    const base = entry ? gitOutput(cwd, "cat-file", "blob", `${commit}:${name}`) : "";
    if (base.includes("\0") || base.includes("\uFFFD")) return false;
    const expected = Buffer.from(upsertMarkedSection(base, MARKER_ID, section));
    if (stat.size !== expected.length) return false;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      return readFileSync(fd).equals(expected);
    } finally { closeSync(fd); }
  } catch {
    return false;
  }
}

function checkoutPath(room: Workspace, file: string) {
  if (room.base !== null) return file;
  return relative(checkoutRoot(room), join(room.cwd, file)).split(sep).join("/");
}

function changedFiles(room: Workspace): Set<string> {
  if (!room.commit || !existsSync(room.cwd)) return new Set();
  const root = checkoutRoot(room);
  const committed = git(root, "diff", "--name-only", "--no-renames", "-z", room.commit, "HEAD", "--");
  const local = git(root, "status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all");
  // Disable rename detection so both sides of a move participate. NUL-delimited
  // records preserve spaces, quotes and newlines in filenames.
  const committedPaths = committed.split("\0").filter(Boolean);
  const records = local.split("\0").filter(Boolean);
  const paths = new Set([...committedPaths, ...records.map(record => record.slice(3))]);
  for (const [file, section] of Object.entries(INSTRUCTIONS)) {
    const name = checkoutPath(room, file);
    if (!paths.has(name)) continue;
    const edits = records.filter(record => record.slice(3) === name);
    // If another version exists in HEAD or the index, a clean-looking working
    // file could mask a user's staged or committed changes. Keep the warning.
    if (edits.length > 1 || (edits.length && committedPaths.includes(name))) continue;
    const status = edits[0]?.slice(0, 2);
    if (status && !["??", "A ", "M ", " M"].includes(status)) continue;
    if (generatedOnly(root, room.commit, name, section, status === "??" || status === "A ")) {
      paths.delete(name);
    }
  }
  return paths;
}

function assignments(room: Workspace) {
  const store = TeamStore.existing(room.dir);
  try {
    const workers = (store?.status().units ?? [])
      .filter(unit => unit.role === "worker" && unit.files.length)
      .map(({ id, task, files }) => ({
        id, task, files: files.map(file => checkoutPath(room, file)),
      }));
    return { paths: new Set(workers.flatMap(worker => worker.files)), workers };
  } finally {
    store?.close();
  }
}

// Check each path and its directory ancestors. This keeps large Git change
// sets out of a quadratic comparison and avoids matching "api" to "api-v2".
function collectMatches(paths: Set<string>, other: Set<string>, matches: Set<string>) {
  for (const file of paths) {
    let path = file;
    for (;;) {
      if (other.has(path)) {
        matches.add(file);
        break;
      }
      const slash = path.lastIndexOf("/");
      if (slash < 0) break;
      path = path.slice(0, slash);
    }
  }
}

export function overlaps(room: Workspace, others: Workspace[]): Array<{
  room: string;
  files: string[];
  details?: { id: string; task: string }[];
}> {
  const peers = others.filter(other => other.project === room.project && other.dir !== room.dir);
  if (!peers.length) return [];
  // Within a checkout there is only one Git diff. Comparing it to itself
  // would report every dirty file as a conflict, even for idle rooms.
  const scopes = assignments(room).paths;
  let local: Set<string> | undefined;
  return peers.flatMap(peer => {
    const shared = checkoutRoot(room) === checkoutRoot(peer);
    const mine = shared ? scopes : (local ??= new Set([...scopes, ...changedFiles(room)]));
    if (!mine.size) return [];
    const { paths, workers } = assignments(peer);
    if (!shared) for (const path of changedFiles(peer)) paths.add(path);
    const matches = new Set<string>();
    collectMatches(mine, paths, matches);
    collectMatches(paths, mine, matches);
    if (!matches.size) return [];
    const files = [...matches].sort();
    const details = workers
      .filter(worker => worker.files.some(scope => files.some(f => f === scope || f.startsWith(scope + "/"))))
      .map(({ id, task }) => ({ id, task }));
    return [{ room: peer.name, files, ...(details.length ? { details } : {}) }];
  });
}
