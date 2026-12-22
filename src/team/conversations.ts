import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { encodeClaudeProjectDir } from "../claude-session";
import { findCodexRolloutFile } from "../thread-state";
import { assignmentPrompt, clientArgs, DIR, SESSION, type Room } from "./clients";
import { isConversationId, TeamStore } from "./store";
import { strayIdentity } from "./workspace";

function saved(path: string) {
  try {
    const file = lstatSync(path);
    return file.isFile() && file.size > 0;
  } catch { return false; }
}

// The client owns history. Only look up its exact ID, never the latest chat
// in the directory (two copies of the same harness can share that directory).
export function recoverConversation(client: string, cwd: string, id: unknown, env = process.env, project = cwd) {
  if (!isConversationId(id)) return;
  const home = env.HOME || homedir();
  if (client === "claude") {
    const base = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    for (const root of new Set([cwd, project])) {
      if (saved(join(base, "projects", encodeClaudeProjectDir(root), id + ".jsonl"))) return id;
    }
  } else if (client === "codex") {
    const path = findCodexRolloutFile(id, env);
    if (path?.endsWith("-" + id + ".jsonl") && saved(path)) return id;
  } else if (client === "agy") {
    const base = join(home, ".gemini", "antigravity-cli");
    if (saved(join(base, "conversations", id + ".pb"))
        || saved(join(base, "brain", id, ".system_generated", "logs", "transcript.jsonl"))) return id;
  }
}

// Only these are bounded. Whatever a later Codex adds counts as full access.
function unbounded({ permission_profile: profile, sandbox_policy: sandbox }: Record<string, any>) {
  if (profile) return profile.type !== "managed" || profile.file_system?.type !== "restricted";
  return !["read-only", "workspace-write"].includes(sandbox?.type);
}

/** Whether Codex would reopen this saved chat with full access. Like Codex,
 * prefer the last settings saved for the chat itself, which can change without
 * a turn, to those that a turn ran with. What this can't read counts as full. */
export function reopensWithFullAccess(file: string, id: string) {
  const step = 4 << 20;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    let end = fstatSync(fd).size;
    let rest = Buffer.alloc(0);
    let latest: Record<string, any> | undefined;
    let unowned: Record<string, any> | undefined;
    // Read from the end. A chat can reach gigabytes, so give up after a while.
    for (let read = 0; end > 0 && read < 16; read++) {
      const start = Math.max(0, end - step);
      const chunk = Buffer.alloc(end - start);
      readSync(fd, chunk, 0, chunk.length, start);
      const bytes = Buffer.concat([chunk, rest]);
      // The first line continues in the part before it.
      const whole = start ? bytes.indexOf(10) + 1 : 0;
      for (let to = bytes.length; to > whole;) {
        const from = bytes.lastIndexOf(10, to - 2) + 1;
        const line = bytes.subarray(from, to);
        to = from;
        if (!line.includes("thread_settings_applied") && !line.includes("turn_context")) continue;
        let entry;
        try { entry = JSON.parse(line.toString()); } catch { continue; /* An interrupted write. */ }
        const { type, payload } = entry;
        if (type === "turn_context" && payload) latest ??= payload;
        // Messages can quote these names, so only a record of the type counts.
        if (type !== "event_msg" || payload?.type !== "thread_settings_applied") continue;
        const settings = payload.thread_settings ?? {};
        if (payload.thread_id === id) return unbounded(unowned ?? settings);
        // A fork starts with the records of the chat that it came from.
        unowned = payload.thread_id ? undefined : unowned ?? settings;
        latest ??= settings;
      }
      rest = whole || !start ? bytes.subarray(0, whole) : bytes;
      end = start;
    }
    return end > 0 || !latest || unbounded(latest);
  } catch { return true; } finally { if (fd !== undefined) closeSync(fd); }
}

interface Folder { cwd: string; project?: string; env: NodeJS.ProcessEnv }

/** The operator's own Codex permissions in this folder, as launch options.
 * Codex itself answers, because only Codex knows which layers apply and which
 * projects are trusted. Without an answer, use its strictest settings. */
export async function codexSettings(codex: string, { cwd, project, env }: Folder, timeout = 5000) {
  let own: Record<string, any> = {};
  const proc = Bun.spawn([codex, "app-server"], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), timeout);
  try {
    for (const message of [
      { id: 1, method: "initialize", params: { clientInfo: { name: "agentbridge", version: "1" } } },
      { method: "initialized" },
      { id: 2, method: "config/read", params: { cwd } },
    ]) proc.stdin.write(JSON.stringify(message) + "\n");
    await proc.stdin.flush();
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of proc.stdout) {
      const lines = (text + decoder.decode(chunk, { stream: true })).split("\n");
      text = lines.pop()!;
      const answer = lines.map(line => JSON.parse(line)).find(line => line.id === 2);
      if (!answer) continue;
      own = answer.result?.config ?? {};
      break;
    }
  } catch { /* An older or broken Codex. */ } finally {
    clearTimeout(timer);
    proc.kill();
  }
  const toml = (value: unknown): string => Array.isArray(value) ? `[${value.map(toml)}]`
    : value && typeof value === "object" ? `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`)}}`
    : JSON.stringify(value);
  // Codex lets its sandbox write in a trusted project unless told otherwise.
  // Its decision about the folder itself wins over the one about the project.
  const level = [cwd, project].map(path => path && own.projects?.[path]?.trust_level).find(Boolean);
  // In a folder marked untrusted, Codex asks before most commands by default.
  // No launch option can request that, so allow no changes there instead.
  const wary = level === "untrusted" && !own.approval_policy;
  const settings = {
    approval_policy: own.approval_policy ?? "on-request",
    approvals_reviewer: own.approvals_reviewer ?? "user",
    // With both kinds set, the winner depends on their layers.
    ...(own.default_permissions && !own.sandbox_mode && !wary ? { default_permissions: own.default_permissions }
      : { sandbox_mode: wary || own.default_permissions ? "read-only" : own.sandbox_mode ?? (level === "trusted" ? "workspace-write" : "read-only") }),
  };
  return Object.entries(settings).flatMap(([key, value]) => ["-c", `${key}=${toml(value)}`]);
}

/** Codex reopens a chat with its saved access unless the launch names another.
 * Returns the options that take full access away again. */
export async function codexReset(codex: string, id: string, folder: Folder) {
  const file = findCodexRolloutFile(id, folder.env);
  return !file || reopensWithFullAccess(file, id) ? codexSettings(codex, folder) : [];
}

export interface Conversation {
  resume?: string;
  /** Codex options for a saved chat that had more access than this launch. */
  reset?: string[];
  remember(id: unknown): void;
  started?(pid: number): void;
}

export function interactiveArgs(client: string, args: string[], chat: Conversation, prompt?: string, room?: Room) {
  const { resume } = chat;
  if (client === "claude") {
    const id = resume ?? randomUUID();
    if (!resume) chat.remember(id);
    // A fork can be either an interactive /branch or a background copy.
    // Check the foreground client's final ID instead of adopting every fork.
    const hook = { type: "command", command: 'exec "$AGENTBRIDGE_CLI" __claude_session' };
    // One background listener per foreground conversation. Claude queues the
    // reminder itself, preserving any active turn, approval or unsent draft.
    // Stop does not fire after an interrupt, so each prompt subscribes again.
    const command = 'exec "$AGENTBRIDGE_CLI" __claude_inbox';
    const inbox = { hooks: [{ type: "command", command, async: true, asyncRewake: true, timeout: 604800 }] };
    // The room marks an agent that waits for the operator.
    const asks = { matcher: "permission_prompt|elicitation_dialog|elicitation_url_dialog", hooks: [{ type: "command", command, async: true }] };
    return clientArgs(client, [...args, resume ? "--resume" : "--session-id", id], prompt, {
      hooks: {
        SessionStart: [{ matcher: "clear|resume", hooks: [hook] }, inbox],
        UserPromptSubmit: [inbox],
        Notification: [asks],
        Stop: [inbox],
        StopFailure: [inbox],
        SessionEnd: [{ matcher: "prompt_input_exit|logout|other", hooks: [hook] }],
      },
    });
  }
  if (client === "codex") {
    // The per-launch MCP config selects Codex's embedded server, including
    // on releases that predate the --no-daemon option.
    const { env } = room ?? {};
    return clientArgs(client, resume ? ["resume", ...(chat.reset ?? []), ...args, resume] : args, prompt, undefined, room);
  }
  if (client === "agy") {
    // The title callback sees the active conversation ID. Scope it to this
    // PTY and apply it after native permission selection. No global hooks.
    const settings = { title: { type: "command", command: '"$AGENTBRIDGE_CLI" __agy_title' } };
    return clientArgs(client, ["--no-server", ...args, ...(resume ? ["--conversation", resume] : [])],
      prompt, settings, room);
  }
  return clientArgs(client, args, prompt);
}

// Never pass hook input or message content over the socket. Only the original
// Claude process can subscribe. A clean close supersedes a previous listener.
// A listener from a prompt belongs to a running turn. It carries new mail but
// no retry, so a long turn is never reported as a stalled one.
export async function claudeInbox() {
  const session = process.env[SESSION];
  const dir = process.env[DIR];
  if (!dir || !isConversationId(session)) return;
  try {
    const event = await Bun.stdin.json();
    const name = event?.hook_event_name;
    // A dialog can belong to a subagent. It waits for the operator as well.
    if (event?.agent_id && name !== "Notification") return;
    if (!["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "Notification"].includes(name)) return;
    const record = JSON.parse(readFileSync(join(dir, "terminals", session + ".json"), "utf8"));
    if (record.clientPid !== process.ppid) return;
    const socket = createConnection(record.socket);
    socket.once("connect", () => socket.write(name === "Notification" ? "ask\n" : name === "UserPromptSubmit" ? "inbox turn\n" : "inbox\n"));
    socket.on("error", () => socket.destroy());
    socket.once("data", data => {
      if (data.toString() === "1") {
        console.error(assignmentPrompt("claude"));
        process.exitCode = 2;
      }
      socket.destroy();
    });
  } catch { /* Missing registration or malformed hook input. */ }
}

export async function nativeSessionUpdate(client: "claude" | "agy") {
  const session = process.env[SESSION];
  const dir = process.env[DIR];
  if (!session || !dir || strayIdentity(dir)) return;
  // Do not log, forward or store the hook input. It can contain private
  // account and workspace information in addition to the conversation ID.
  let title = "Antigravity";
  try {
    const state = await Bun.stdin.json();
    if (client === "agy" && state?.agent_state) {
      title += state.tool_confirmation_pending === true ? " · asking" : state.agent_state === "idle" ? " · idle" : " · busy";
    }
    if (client === "claude") {
      if (state?.agent_id) return;
      if (state?.hook_event_name === "SessionEnd") {
        if (!isConversationId(session) || !["prompt_input_exit", "logout", "other"].includes(state.reason)) return;
        // exec replaces the hook shell, so only the PTY's original client
        // can confirm its final ID. Ignore background children and old hooks.
        const record = JSON.parse(readFileSync(join(dir, "terminals", session + ".json"), "utf8"));
        if (record.clientPid !== process.ppid) return;
      }
    }
    const id = client === "agy" ? state?.conversation_id : state?.session_id;
    if (isConversationId(id)) {
      const store = TeamStore.existing(dir);
      try { store?.rememberConversation(session, client, id); }
      finally { store?.close(); }
    }
  } catch { /* A missing or malformed update must not interrupt the client. */ }
  if (client === "agy") console.log(title);
}
