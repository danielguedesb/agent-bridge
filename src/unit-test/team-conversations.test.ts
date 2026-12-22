import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeClaudeProjectDir } from "../claude-session";
import { codexReset, codexSettings, interactiveArgs, recoverConversation, reopensWithFullAccess } from "../team/conversations";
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

  const turn = (sandbox: string, policy = "on-request") => JSON.stringify({
    timestamp: "2026-12-22T00:00:00Z", type: "turn_context", payload: { approval_policy: policy, sandbox_policy: { type: sandbox } },
  }) + "\n";
  const bounded = { type: "managed", file_system: { type: "restricted", entries: [] }, network: "restricted" };
  const applied = (profile: object, owner?: string) => JSON.stringify({
    timestamp: "2026-12-22T00:00:00Z", type: "event_msg",
    payload: { type: "thread_settings_applied", thread_id: owner, thread_settings: { approval_policy: "never", permission_profile: profile } },
  }) + "\n";

  test("a Codex chat tells which access it reopens with", () => {
    const file = join(home, "rollout.jsonl");
    const id = randomUUID();
    const said = (text: string) => JSON.stringify({ type: "response_item", payload: { text } }) + "\n";
    const reopens = (...lines: string[]) => { save(file, lines.join("")); return reopensWithFullAccess(file, id); };
    const full = turn("danger-full-access", "never");
    const disabled = { type: "disabled" };
    expect(reopens(said("Hi"), turn("workspace-write"), said("Bye"))).toBe(false);
    expect(reopens(full, turn("read-only"))).toBe(false);
    expect(reopens(turn("workspace-write"), full, said("Bye"))).toBe(true);
    // Settings that changed without a turn, in both directions.
    expect(reopens(turn("workspace-write"), applied(bounded, id), applied(disabled, id))).toBe(true);
    expect(reopens(full, applied(disabled, id), applied(bounded, id))).toBe(false);
    // A turn that was running can still record the access from before a change.
    expect(reopens(applied(bounded, id), full)).toBe(false);
    expect(reopens(applied(disabled, id), turn("read-only"))).toBe(true);
    // A fork brings along the settings of the chat it came from.
    expect(reopens(applied(disabled, id), applied(bounded, randomUUID()))).toBe(true);
    expect(reopens(applied(bounded, id), applied(disabled, randomUUID()))).toBe(false);
    // Older records name no chat. They count after the chat's own.
    expect(reopens(applied(bounded, id), applied(disabled))).toBe(true);
    expect(reopens(applied(bounded, id), applied(bounded, randomUUID()), applied(disabled))).toBe(false);
    // A message can quote a record, and an interrupted write leaves half of one.
    expect(reopens(full, said(turn("workspace-write")), said(applied(bounded, id)))).toBe(true);
    expect(reopens(turn("workspace-write"), full.slice(0, 60))).toBe(false);
    // Several reads back, with the record cut by the edge of one.
    const long = said("x".repeat(3 << 20)).repeat(3);
    expect(reopens(full, long)).toBe(true);
    expect(reopens(full, applied(bounded, id), long)).toBe(false);
    for (let cut = 0; cut < 200; cut += 40) {
      expect(reopens(full, turn("workspace-write"), said("x".repeat((4 << 20) - said("").length - cut)))).toBe(false);
    }
    // Anything else could be full access.
    for (const unknown of ["", "{}\n", said("turn_context"), turn("external-sandbox"), '{"type":"turn_context"}\n',
      applied({ type: "external" }, id), applied({ type: "managed", file_system: { type: "unrestricted" } }, id)]) expect(reopens(unknown)).toBe(true);
    expect(reopensWithFullAccess(file.replace("rollout", "folder"), id)).toBe(true);
  });

  test("full access is taken away with the settings that Codex itself reports for the folder", async () => {
    const codex = join(home, "codex");
    const folder = { cwd: home, project: "/projects/demo", env: { HOME: home, CODEX_HOME: join(home, "state"), PATH: process.env.PATH } };
    const answers = (config: object | null) => {
      const lines = ['{"id":1,"result":{}}', '{"method":"noise"}', JSON.stringify(config ? { id: 2, result: { config } } : { id: 2, error: { code: -32601 } })];
      writeFileSync(codex, `#!/bin/sh\n[ "$1" = app-server ] || exit 1\nread a; read b; read c\ncat <<'END'\n${lines.join("\n")}\nEND\nsleep 5\n`, { mode: 0o700 });
    };
    const settings = async (config: object | null) => { answers(config); return (await codexSettings(codex, folder)).filter(arg => arg !== "-c"); };
    const strict = ['approval_policy="on-request"', 'approvals_reviewer="user"', 'sandbox_mode="read-only"'];
    const own = await settings({ approval_policy: { granular: { rules: true } }, approvals_reviewer: null, sandbox_mode: "workspace-write" });
    expect(own).toEqual(['approval_policy={"granular"={"rules"=true}}', 'approvals_reviewer="user"', 'sandbox_mode="workspace-write"']);
    expect((Bun.TOML.parse(own[0]) as any).approval_policy.granular.rules).toBe(true);
    expect(await settings({ default_permissions: "strict", sandbox_mode: null })).toEqual([...strict.slice(0, 2), 'default_permissions="strict"']);
    // Codex can write in a project only once the operator trusts it.
    expect(await settings({})).toEqual(strict);
    expect(await settings({ projects: { "/projects/demo": { trust_level: "untrusted" } } })).toEqual(strict);
    expect(await settings({ projects: { "/projects/demo": { trust_level: "trusted" } } })).toEqual([...strict.slice(0, 2), 'sandbox_mode="workspace-write"']);
    // The decision about the folder itself wins over the one about its project.
    expect(await settings({ projects: { "/projects/demo": { trust_level: "trusted" }, [home]: { trust_level: "untrusted" } } })).toEqual(strict);
    // Codex asks more in an untrusted folder than an option can say, so nothing may change there.
    const untrusted = { projects: { [home]: { trust_level: "untrusted" } } };
    expect(await settings({ ...untrusted, sandbox_mode: "workspace-write" })).toEqual(strict);
    expect(await settings({ ...untrusted, default_permissions: "wide" })).toEqual(strict);
    expect(await settings({ ...untrusted, sandbox_mode: "workspace-write", approval_policy: "on-request" }))
      .toEqual([...strict.slice(0, 2), 'sandbox_mode="workspace-write"']);
    // A project's own limit wins over the operator's general profile.
    expect(await settings({ default_permissions: "wide", sandbox_mode: "read-only" })).toEqual(strict);
    expect(await settings(null)).toEqual(strict);
    writeFileSync(codex, "#!/bin/sh\nexec sleep 5\n", { mode: 0o700 });
    expect((await codexSettings(codex, folder, 200)).filter(arg => arg !== "-c")).toEqual(strict);

    answers({ sandbox_mode: "workspace-write" });
    const id = randomUUID();
    const file = join(home, "state", "sessions", "2026", "12", "22", `rollout-2026-12-22T00-00-00-${id}.jsonl`);
    save(file, turn("danger-full-access", "never"));
    const reset = await codexReset(codex, id, folder);
    expect(reset).toContain('sandbox_mode="workspace-write"');
    // What the operator chose inside the client stays, stricter or not.
    save(file, turn("danger-full-access", "never") + applied(bounded, id));
    expect(await codexReset(codex, id, folder)).toEqual([]);

    const args = (chat: object) => interactiveArgs("codex", ["--safe"], { remember: () => {}, ...chat }, undefined, { root: home, env: folder.env });
    expect(args({ resume: id, reset }).slice(-8)).toEqual(["resume", ...reset, id]);
    expect(args({ resume: id, reset: [] }).slice(-2)).toEqual(["resume", id]);
    expect(args({ resume: id }).slice(-2)).toEqual(["resume", id]);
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
