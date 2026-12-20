import { lstatSync, readFileSync } from "node:fs";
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

export interface Conversation {
  resume?: string;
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
    const inbox = { hooks: [{
      type: "command", command: 'exec "$AGENTBRIDGE_CLI" __claude_inbox',
      async: true, asyncRewake: true, timeout: 604800,
    }] };
    return clientArgs(client, [...args, resume ? "--resume" : "--session-id", id], prompt, {
      hooks: {
        SessionStart: [{ matcher: "clear|resume", hooks: [hook] }, inbox],
        UserPromptSubmit: [inbox],
        Stop: [inbox],
        StopFailure: [inbox],
        SessionEnd: [{ matcher: "prompt_input_exit|logout|other", hooks: [hook] }],
      },
    });
  }
  if (client === "codex") {
    // The per-launch MCP config selects Codex's embedded server, including
    // on releases that predate the --no-daemon option.
    return clientArgs(client, resume ? ["resume", ...args, resume] : args, prompt);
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
    if (event?.agent_id || !["SessionStart", "UserPromptSubmit", "Stop", "StopFailure"].includes(name)) return;
    const record = JSON.parse(readFileSync(join(dir, "terminals", session + ".json"), "utf8"));
    if (record.clientPid !== process.ppid) return;
    const socket = createConnection(record.socket);
    socket.once("connect", () => socket.write(name === "UserPromptSubmit" ? "inbox turn\n" : "inbox\n"));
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
      title += state.agent_state === "idle" ? " · idle" : " · busy";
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
