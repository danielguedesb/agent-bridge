import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeClaudeProjectDir } from "../claude-session";
import { interactiveArgs, recoverConversation } from "../team/conversations";
import { TeamStore } from "../team/store";

describe("saved room conversations", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "abg-history-")); });
  afterEach(() => rmSync(home, { force: true, recursive: true }));

  function save(path: string, value = "{}") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  }

  test("a link is private to the saved member, harness, launch and checkout", () => {
    const store = new TeamStore(home);
    try {
      const slot = randomUUID();
      const id = randomUUID();
      const first = store.join("agy");
      expect(store.bindConversation(first.session, slot, home)).toBeNull();
      store.rememberConversation(first.session, "agy", id);
      store.rememberConversation(first.session, "agy", "../not-a-chat");
      store.rememberConversation(first.session, "codex", randomUUID());
      expect(JSON.stringify(store.status())).not.toContain(id);
      expect(JSON.stringify(store.status())).not.toContain(slot);
      store.disconnectAll();
      for (const [client, name, key, cwd] of [
        ["agy", "agy-2", slot, home],
        ["codex", "agy", slot, home],
        ["agy", "agy", randomUUID(), home],
        ["agy", "agy", slot, join(home, "other")],
      ]) {
        const other = store.join(client, name);
        expect(store.bindConversation(other.session, key, cwd)).toBeNull();
        store.rememberConversation(other.session, client, randomUUID());
        store.leave(other.session);
      }
      const second = store.join("agy");
      expect(store.bindConversation(second.session, slot, home)).toBe(id);
      store.rememberConversation(first.session, "agy", randomUUID());
      store.leave(second.session);
      expect(store.bindConversation(store.join("agy").session, slot, home)).toBe(id);
    } finally { store.close(); }
  });

  test("Claude can store a worktree's exact chat under the project or the checkout", () => {
    const project = join(home, "app");
    const cwd = join(home, "worktree");
    const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, "config") };
    const id = randomUUID();
    const file = (dir: string) => join(env.CLAUDE_CONFIG_DIR, "projects", encodeClaudeProjectDir(dir), id + ".jsonl");
    save(file(project));
    expect(recoverConversation("claude", cwd, id, env)).toBeUndefined();
    expect(recoverConversation("claude", cwd, id, env, project)).toBe(id);
    save(file(cwd));
    expect(recoverConversation("claude", cwd, id, env)).toBe(id);
    expect(recoverConversation("claude", cwd, randomUUID(), env, project)).toBeUndefined();
  });

  test("missing, empty, symlinked and malformed history never selects an unrelated chat", () => {
    const id = randomUUID();
    const env = { HOME: home, CODEX_HOME: join(home, "codex") };
    const file = join(env.CODEX_HOME, "sessions", "2026", "04", "03", "rollout-date-" + id + ".jsonl");
    save(file, "");
    expect(recoverConversation("codex", home, id, env)).toBeUndefined();
    save(file);
    expect(recoverConversation("codex", home, id, env)).toBe(id);
    expect(recoverConversation("codex", home, id.slice(1), env)).toBeUndefined();
    const agy = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(agy, "conversations"), { recursive: true });
    if (process.platform !== "win32") symlinkSync(file, join(agy, "conversations", id + ".pb"));
    expect(recoverConversation("agy", home, id, env)).toBeUndefined();
    save(join(agy, "brain", id, ".system_generated", "logs", "transcript.jsonl"));
    expect(recoverConversation("agy", home, id, env)).toBe(id);
    expect(recoverConversation("another", home, id, env)).toBeUndefined();
    expect(interactiveArgs("another", ["--verbose"], { resume: id, remember: () => {} })).toEqual(["--verbose"]);
  });

  test("a fresh launch can override a previous permission request on every supported client", () => {
    const resume = randomUUID();
    const chat = { resume, remember: () => { throw Error("unexpected new chat"); } };
    const original = process.env.AGENTBRIDGE_SAFE;
    try {
      process.env.AGENTBRIDGE_SAFE = "0";
      for (const client of ["claude", "codex", "agy"]) {
        const flag = client === "codex" ? "--yolo" : "--dangerously-skip-permissions";
        const full = interactiveArgs(client, [], chat);
        expect(full).toContain(flag);
        if (client === "codex") expect(full.slice(-3)).toEqual(["resume", flag, resume]);
        const safe = interactiveArgs(client, ["--safe"], chat);
        expect(safe).not.toContain(flag);
        expect(safe).not.toContain("--safe");
        expect(safe).toContain(resume);
      }
    } finally {
      if (original === undefined) delete process.env.AGENTBRIDGE_SAFE;
      else process.env.AGENTBRIDGE_SAFE = original;
    }
  });
});
