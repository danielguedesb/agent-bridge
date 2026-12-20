import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strayIdentity } from "../team/workspace";

describe("a room identity outside its room", () => {
  let root: string;
  let dir: string;
  let project: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "abg-identity-")));
    dir = join(root, "state", "pairs", "main-1");
    project = join(root, "project");
    for (const path of [dir, join(project, "pkg", "deep"), join(root, "project2"), join(root, "other")]) {
      mkdirSync(path, { recursive: true });
    }
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function room(fields: Record<string, unknown> = {}) {
    writeFileSync(join(dir, "workspace.json"), JSON.stringify({
      project, cwd: project, name: "main", branch: null, base: null, commit: null, dir, ...fields,
    }));
  }

  test("holds in the room's checkout and below it, through a link too", () => {
    room();
    expect(strayIdentity(dir, undefined, project)).toBeUndefined();
    expect(strayIdentity(dir, undefined, join(project, "pkg", "deep"))).toBeUndefined();
    symlinkSync(project, join(root, "alias"), "junction");
    expect(strayIdentity(dir, undefined, join(root, "alias", "pkg"))).toBeUndefined();
  });

  test("is refused in another project, a sibling with the same prefix and the parent folder", () => {
    room();
    for (const elsewhere of [join(root, "other"), join(root, "project2"), root]) {
      const reason = strayIdentity(dir, undefined, elsewhere);
      expect(reason).toContain(`inherited the identity of the room in ${project} but runs in ${elsewhere}.`);
      expect(reason).toContain("It is not a member of that room, so team tools are off.");
    }
  });

  test("a room started in a subfolder covers its whole checkout", () => {
    room({ cwd: join(project, "pkg") });
    expect(strayIdentity(dir, undefined, project)).toBeUndefined();
    expect(strayIdentity(dir, undefined, join(project, "pkg", "deep"))).toBeUndefined();
    expect(strayIdentity(dir, undefined, join(root, "other"))).toBeDefined();
  });

  test("a room in its own worktree does not cover the checkout it came from", () => {
    const worktree = join(root, "state", "worktrees", "main-1");
    mkdirSync(join(worktree, "src"), { recursive: true });
    room({ cwd: worktree, base: "main", branch: "abg/main-1" });
    expect(strayIdentity(dir, undefined, join(worktree, "src"))).toBeUndefined();
    expect(strayIdentity(dir, undefined, project)).toContain(`the room in ${worktree} but runs in ${project}.`);
    room({ sharedWorktree: worktree });
    expect(strayIdentity(dir, undefined, worktree)).toBeUndefined();
    expect(strayIdentity(dir, undefined, project)).toBeDefined();
  });

  test("holds in the folder where the unit's own terminal staged a server, for that unit only", () => {
    room();
    const session = randomUUID();
    const launch = join(root, "launch");
    const staged = join(launch, "agy", ".agents", "plugins", "agentbridge");
    mkdirSync(staged, { recursive: true });
    mkdirSync(join(dir, "terminals"));
    writeFileSync(join(dir, "terminals", session + ".json"), JSON.stringify({ id: "agy", socket: join(launch, "pty") }));
    expect(strayIdentity(dir, session, staged)).toBeUndefined();
    expect(strayIdentity(dir, session, launch)).toBeUndefined();
    expect(strayIdentity(dir, session, join(root, "other"))).toBeDefined();
    expect(strayIdentity(dir, session, root)).toBeDefined();
    // Another unit, a name that is no session and a record without a folder.
    for (const other of [randomUUID(), undefined, "", "../terminals/" + session, session + ".json"]) {
      expect(strayIdentity(dir, other, staged)).toContain(`but runs in ${staged}.`);
    }
    writeFileSync(join(dir, "terminals", session + ".json"), JSON.stringify({ id: "agy" }));
    expect(strayIdentity(dir, session, staged)).toBeDefined();
    writeFileSync(join(dir, "terminals", ".json"), JSON.stringify({ socket: join(launch, "pty") }));
    expect(strayIdentity(dir, undefined, staged)).toBeDefined();
  });

  test("a state directory that records no checkout is left as it was", () => {
    expect(strayIdentity(dir, undefined, join(root, "other"))).toBeUndefined();
    expect(strayIdentity(join(root, "missing"), undefined, join(root, "other"))).toBeUndefined();
    writeFileSync(join(dir, "workspace.json"), "{ not json");
    expect(strayIdentity(dir, undefined, join(root, "other"))).toBeUndefined();
    for (const record of ["null", "[]", '"text"', JSON.stringify({ name: "main" }), JSON.stringify({ project: 1, cwd: project })]) {
      writeFileSync(join(dir, "workspace.json"), record);
      expect(strayIdentity(dir, undefined, join(root, "other"))).toBeUndefined();
    }
  });

  test("a room whose checkout is gone holds nowhere else", () => {
    room();
    rmSync(project, { recursive: true });
    expect(strayIdentity(dir, undefined, join(root, "other"))).toContain(`the room in ${project} but runs in`);
  });

  test("the working directory of the process is the default", () => {
    room();
    const here = realpathSync(process.cwd());
    expect(strayIdentity(dir)).toContain(`but runs in ${here}.`);
    room({ project: here, cwd: here });
    expect(strayIdentity(dir)).toBeUndefined();
  });
});
