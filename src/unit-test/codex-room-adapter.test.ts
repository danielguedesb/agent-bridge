import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../codex-adapter";
import { CODEX_PROXY_ROUTING } from "../collaboration-content";
import { CODEX_ROOM_TOOLS, CodexRoomInbox, roomToolResult } from "../codex-room";
import { TeamStore } from "../team/store";
import { TEAM_TOOLS, TeamConnection } from "../team/tools";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "abg-room-adapter-"));
  const adapter = new CodexAdapter(4510, 4511, join(dir, "test.log")) as any;
  const replies: any[] = [];
  const forwarded: any[] = [];
  adapter.appServerWs = { readyState: WebSocket.OPEN, send: (raw: string) => replies.push(JSON.parse(raw)) };
  adapter.tuiWs = { send: (raw: string) => forwarded.push(JSON.parse(raw)) };
  adapter.threadId = "thread-a";
  adapter.roomTools.threads.add("thread-a");
  return { adapter, replies, forwarded, dir };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function request(tool = "agentbridge_room_members", threadId = "thread-a") {
  return { id: 9, method: "item/tool/call", params: { tool, threadId, arguments: {} } };
}

describe("Codex room dynamic protocol", () => {
  test("a correlated terminal releases room input even when started notifications are opted out", () => {
    const { adapter, replies } = setup();
    const inbox = new CodexRoomInbox(adapter, () => true, () => {});
    try {
      inbox.enqueue("first"); inbox.flush();
      adapter.handleAppServerPayload(JSON.stringify({ id: replies[0].id, result: { turn: { id: "room-turn" } } }));
      adapter.handleServerNotification({ method: "turn/completed", params: { threadId: "thread-a", turn: { id: "unrelated" } } });
      expect(inbox.active).toBe(true);
      adapter.handleServerNotification({ method: "turn/completed", params: { threadId: "thread-a", turn: { id: "room-turn" } } });
      expect(inbox.active).toBe(false);
      inbox.enqueue("second"); inbox.flush();
      expect(replies).toHaveLength(2);
    } finally { inbox.stop(); adapter.clearResponseTrackingState(); adapter.resetTurnState("test cleanup"); }
  });

  for (const source of ["local", "tui"] as const) {
    test(`room notices wait for a ${source} start through its response and turn completion`, () => {
      const { adapter, replies } = setup();
      adapter.tuiWs.data = { connId: 0 };
      const inbox = new CodexRoomInbox(adapter, () => true, () => {});
      try {
        if (source === "local") adapter.injectMessage("explicit local task");
        else adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "turn/start", params: { threadId: "thread-a", input: [] } }));
        const start = replies[0];
        inbox.enqueue("external notice"); inbox.flush();
        expect(replies).toHaveLength(1); // never turn/start again: native Codex would STEER the user turn
        adapter.handleAppServerPayload(JSON.stringify({ id: start.id, result: { turn: { id: "user-turn" } } }));
        inbox.flush(); expect(replies).toHaveLength(1); // response can arrive before turn/started
        adapter.handleServerNotification({ method: "turn/started", params: { threadId: "thread-a", turn: { id: "user-turn" } } });
        inbox.flush(); expect(replies).toHaveLength(1);
        expect(inbox.isRoomTurn("user-turn")).toBe(false);
        adapter.handleServerNotification({ method: "turn/completed", params: { threadId: "thread-a", turn: { id: "user-turn" } } });
        inbox.flush(); expect(replies).toHaveLength(2);
      } finally { inbox.stop(); adapter.clearResponseTrackingState(); adapter.resetTurnState("test cleanup"); }
    });

    test(`a ${source} rejected start or connection reset releases the automatic notice gate`, () => {
      const { adapter, replies } = setup();
      adapter.tuiWs.data = { connId: 0 };
      const start = () => source === "local" ? adapter.injectMessage("task") :
        adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "turn/start", params: { threadId: "thread-a", input: [] } }));
      try {
        start(); expect(adapter.canInjectRoomNotice()).toBe(false);
        adapter.handleAppServerPayload(JSON.stringify({ id: replies[0].id, error: { message: "rejected" } }));
        expect(adapter.canInjectRoomNotice()).toBe(true);
        start();
        adapter.handleAppServerPayload(JSON.stringify({ id: replies[1].id, result: { turn: { id: "accepted" } } }));
        expect(adapter.canInjectRoomNotice()).toBe(false);
        adapter.clearResponseTrackingState(); adapter.resetTurnState("connection lost");
        expect(adapter.canInjectRoomNotice()).toBe(true);
      } finally { adapter.clearResponseTrackingState(); adapter.resetTurnState("test cleanup"); }
    });
  }

  test("explicit TUI input can take over a room turn only after its start succeeds", () => {
    const { adapter, replies } = setup();
    adapter.tuiWs.data = { connId: 0 };
    const inbox = new CodexRoomInbox(adapter, () => true, () => {});
    try {
      inbox.enqueue("notice"); inbox.flush();
      adapter.handleAppServerPayload(JSON.stringify({ id: replies[0].id, result: { turn: { id: "room-turn" } } }));
      expect(inbox.isRoomTurn("room-turn")).toBe(true);
      adapter.handleServerNotification({ method: "turn/started", params: { threadId: "thread-a", turn: { id: "room-turn" } } });
      adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "turn/start", params: { threadId: "thread-a", input: [] } }));
      adapter.handleAppServerPayload(JSON.stringify({ id: replies[1].id, error: { message: "rejected" } }));
      expect(inbox.isRoomTurn("room-turn")).toBe(true);
      adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 2, method: "turn/start", params: { threadId: "thread-a", input: [] } }));
      adapter.handleAppServerPayload(JSON.stringify({ id: replies[2].id, result: { turn: { id: "room-turn" } } }));
      expect(inbox.isRoomTurn("room-turn")).toBe(false);
    } finally { inbox.stop(); adapter.clearResponseTrackingState(); adapter.resetTurnState("test cleanup"); }
  });

  test("temporary TUI helper threads do not steal room calls or end the user turn", async () => {
    const { adapter, replies } = setup();
    adapter.tuiWs.data = { connId: 0 };
    adapter.configureRoomTools(() => true, async () => roomToolResult(true, "members"));
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: "temporary-structured-123", method: "thread/start", params: {} }));
    const outgoing = replies.shift();
    expect(outgoing.params.dynamicTools).toBeUndefined();
    adapter.handleAppServerPayload(JSON.stringify({ id: outgoing.id, result: { thread: { id: "helper" } } }));
    expect(adapter.threadId).toBe("thread-a");
    adapter.turnInProgress = true;
    adapter.handleServerNotification({ method: "turn/completed", params: { threadId: "helper", turn: { id: "helper-turn" } } });
    expect(adapter.turnInProgress).toBe(true);
    const req = request(); adapter.handleServerRequest(req, JSON.stringify(req));
    await tick(); expect(replies[0].result.success).toBe(true);
    adapter.clearResponseTrackingState();
  });

  test("refreshes a late room mapping before replaying a new TUI session", async () => {
    const { adapter, replies } = setup();
    let enabled = false;
    let finish!: () => void;
    adapter.tuiWs.data = { connId: 0 };
    adapter.configureRoomTools(() => enabled, async () => roomToolResult(true, "ok"),
      () => new Promise<void>(resolve => { finish = () => { enabled = true; resolve(); }; }));
    let reconnects = 0;
    adapter.reconnectAppServerForNewSession = (ws: any) => {
      reconnects++;
      const pending = adapter.pendingTuiMessages.splice(0);
      adapter.reconnectingForNewSession = false;
      adapter.replayingBufferedMessages = true;
      for (const raw of pending) adapter.onTuiMessage(ws, raw);
      adapter.replayingBufferedMessages = false;
    };
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "initialize", params: {} }));
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 2, method: "thread/start", params: {} }));
    expect(replies).toHaveLength(0);
    expect(reconnects).toBe(0);
    finish(); await tick();
    expect(reconnects).toBe(1);
    expect(replies.find((r: any) => r.method === "thread/start").params.dynamicTools.map((t: any) => t.name)).toEqual(CODEX_ROOM_TOOLS.map(t => t.name));
    adapter.clearResponseTrackingState();
  });

  test("registers only a successfully created thread and retains ownership across adapter restart", () => {
    const { adapter, replies } = setup();
    adapter.roomTools.threads.clear();
    adapter.configureRoomTools(() => true, async () => roomToolResult(true, "ok"));
    adapter.tuiWs.data = { connId: 0 };
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 7, method: "thread/start", params: {} }));
    const outgoing = replies[0];
    expect(outgoing.params.dynamicTools.map((t: any) => t.name)).toEqual(CODEX_ROOM_TOOLS.map(t => t.name));
    expect(adapter.roomTools.threads.has("created-thread")).toBe(false);
    adapter.handleAppServerPayload(JSON.stringify({ id: outgoing.id, result: { thread: { id: "created-thread" } } }));
    expect(adapter.roomTools.threads.has("created-thread")).toBe(true);
    const restored = new CodexAdapter(4510, 4511, adapter.logFile) as any;
    expect(restored.roomTools.threads.has("created-thread")).toBe(true);
    adapter.clearResponseTrackingState();
  });

  test("enables experimental handshake before room resolution and preserves existing tools", () => {
    const { adapter, replies } = setup();
    let enabled = false;
    adapter.tuiWs.data = { connId: 0 };
    adapter.replayingBufferedMessages = true;
    adapter.configureRoomTools(() => enabled, async () => roomToolResult(true, "ok"));
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "initialize", params: { capabilities: { optOutNotificationMethods: ["x"] } } }));
    expect(replies[0].params.capabilities).toEqual({ optOutNotificationMethods: ["x"], experimentalApi: true });
    const start = (id: number) => adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id, method: "thread/start", params: { dynamicTools: [{ name: "other" }] } }));
    start(2);
    expect(replies[1].params.dynamicTools).toEqual([{ name: "other" }]);
    enabled = true;
    start(3);
    expect(replies[2].params.dynamicTools.map((t: any) => t.name)).toEqual(["other", ...CODEX_ROOM_TOOLS.map(t => t.name)]);
    adapter.clearResponseTrackingState();
  });

  test("does not replace or intercept a caller's same-name tool on an unregistered thread", async () => {
    const { adapter, replies, forwarded } = setup();
    let calls = 0;
    adapter.roomTools.threads.clear();
    adapter.configureRoomTools(() => true, async () => { calls++; return roomToolResult(true, "ok"); });
    const dynamicTools = [{ name: "agentbridge_room_members", description: "caller tool" }];
    adapter.tuiWs.data = { connId: 0 };
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "thread/start", params: { dynamicTools } }));
    const outgoing = replies.shift();
    expect(outgoing.params.dynamicTools).toEqual(dynamicTools);
    adapter.handleAppServerPayload(JSON.stringify({ id: outgoing.id, result: { thread: { id: "thread-a" } } }));
    const req = request(); adapter.handleServerRequest(req, JSON.stringify(req));
    await tick();
    expect(calls).toBe(0); expect(replies).toHaveLength(0); expect(forwarded).toHaveLength(1);
  });

  test("handles registered room calls with the original server id and forwards unknown tools", async () => {
    const { adapter, replies, forwarded } = setup();
    adapter.configureRoomTools(() => true, async () => roomToolResult(true, "members"));
    const req = request(); adapter.handleServerRequest(req, JSON.stringify(req));
    await tick();
    expect(replies).toEqual([{ id: 9, result: roomToolResult(true, "members") }]);
    expect(forwarded).toHaveLength(0);
    const unknown = request("unrelated_tool"); adapter.handleServerRequest(unknown, JSON.stringify(unknown));
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].params.tool).toBe("unrelated_tool");
  });

  test("rejects stale thread calls without invoking the room handler", async () => {
    const { adapter, replies } = setup();
    let calls = 0;
    adapter.configureRoomTools(() => true, async () => { calls++; return roomToolResult(true, "ok"); });
    adapter.threadId = "thread-b";
    const req = request(); adapter.handleServerRequest(req, JSON.stringify(req));
    await tick(); expect(calls).toBe(0); expect(replies[0].result.success).toBe(false);
  });

  test("never replies to a replacement socket after an asynchronous tool completes", async () => {
    const { adapter, replies } = setup();
    let resolve!: (value: any) => void;
    let valid!: () => boolean;
    adapter.configureRoomTools(() => true, (_name: string, _args: unknown, current: () => boolean) => { valid = current; return new Promise(r => { resolve = r; }); });
    const req = request(); adapter.handleServerRequest(req, JSON.stringify(req));
    await tick(); expect(valid()).toBe(true);
    const replacement: any[] = [];
    adapter.appServerWs = { readyState: WebSocket.OPEN, send: (raw: string) => replacement.push(raw) };
    expect(valid()).toBe(false);
    resolve(roomToolResult(true, "done")); await tick();
    expect(replies).toHaveLength(0); expect(replacement).toHaveLength(0);
  });
});

describe("Codex team tools in a legacy pair", () => {
  let fixture: ReturnType<typeof setup>;
  let store: TeamStore;
  let team: TeamConnection;

  beforeEach(() => {
    fixture = setup();
    const { adapter, dir } = fixture;
    adapter.tuiWs.data = { connId: 0 };
    store = new TeamStore(dir);
    team = new TeamConnection(dir, "codex", () => {});
    // The daemon attaches one local identity to the active registered thread.
    (adapter as CodexAdapter).configureTeamTools(async (name, args, valid) =>
      roomToolResult(true, await team.call(name, args as Record<string, unknown>, valid)));
    adapter.on("threadChanged", () => {
      team.disconnect();
      if (adapter.hasTeamTools) team.connect();
    });
  });

  afterEach(() => {
    fixture.adapter.clearResponseTrackingState();
    team.disconnect();
    store.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  });

  function start(threadId: string, dynamicTools: unknown[] = [], replay = false) {
    const { adapter, replies } = fixture;
    const socket = adapter.appServerWs;
    if (replay) adapter.appServerWs = null;
    adapter.onTuiMessage(adapter.tuiWs, JSON.stringify({ id: 1, method: "thread/start", params: { dynamicTools } }));
    if (replay) {
      adapter.appServerWs = socket;
      adapter.drainOutageQueue();
    }
    const outgoing = replies.shift();
    adapter.handleAppServerPayload(JSON.stringify({ id: outgoing.id, result: { thread: { id: threadId } } }));
    return outgoing.params.dynamicTools;
  }

  async function call(tool: string, args = {}, threadId = fixture.adapter.activeThreadId) {
    const { adapter, replies } = fixture;
    const req = request(tool, threadId);
    req.params.arguments = args;
    adapter.handleAppServerPayload(JSON.stringify(req));
    await tick();
    const reply = replies.shift();
    expect(reply.id).toBe(req.id);
    return reply.result;
  }

  test("replay registers local tools once and keeps caller-owned room tools separate across restart", async () => {
    const { adapter, forwarded } = fixture;
    adapter.configureRoomTools(() => true, async () => roomToolResult(true, "room"));
    const outgoing = start("team-thread", CODEX_ROOM_TOOLS, true);
    expect(outgoing).toEqual([...CODEX_ROOM_TOOLS, ...TEAM_TOOLS.map(tool => ({
      ...tool, type: "function",
      description: tool.description + (tool.name === "team_status" ? "\n" + CODEX_PROXY_ROUTING : ""),
    }))]);
    expect(JSON.stringify(TEAM_TOOLS)).not.toContain("[IMPORTANT]");
    expect(adapter.hasTeamTools).toBe(true);
    const status = await call("team_status");
    expect(JSON.parse(status.contentItems[0].text).self).toBe("codex");
    expect(status.contentItems[1].text).toBe(CODEX_PROXY_ROUTING);
    expect((await call("team_inbox")).contentItems).toHaveLength(1);
    adapter.handleAppServerPayload(JSON.stringify(request("agentbridge_room_members", "team-thread")));
    expect(forwarded[0].params.tool).toBe("agentbridge_room_members");
    const restored = new CodexAdapter(4510, 4511, adapter.logFile) as any;
    expect(restored.teamTools.threads.has("team-thread")).toBe(true);
    expect(restored.roomTools.threads.has("team-thread")).toBe(false);
  });

  test("matching caller tool names and descriptions never grant team ownership, even on replay", async () => {
    const { adapter, forwarded, replies } = fixture;
    adapter.configureRoomTools(() => true, async () => roomToolResult(true, "room"));
    const caller = TEAM_TOOLS.map(tool => ({
      ...tool, type: "function", inputSchema: { type: "object", properties: { custom: { type: "string" } } },
    }));
    expect(start("caller-thread", caller, true)).toEqual([...caller, ...CODEX_ROOM_TOOLS]);
    expect(adapter.hasTeamTools).toBe(false);
    expect(store.status().units).toEqual([]);
    adapter.handleAppServerPayload(JSON.stringify(request("team_status", "caller-thread")));
    expect(forwarded[0].params.tool).toBe("team_status");
    expect(replies).toHaveLength(0);
    expect(await call("agentbridge_room_members")).toEqual(roomToolResult(true, "room"));
  });

  test("a second Codex uses its own sender identity and needs an agreed handoff to assign work", async () => {
    const driver = store.join("codex", undefined, "Fix the build");
    store.claim(driver.session);
    start("local");
    const task = { to: driver.id, role: "reviewer", files: ["src/index.ts"], task: "Check imports" };
    const denied = await call("team_assign", { ...task, session: driver.session });
    expect(denied.success).toBe(false);
    expect(denied.contentItems[0].text).toContain("Only the current driver");
    expect((await call("team_send", { to: driver.id, text: "Ready", sender: driver.id })).success).toBe(true);
    expect((await store.inbox(driver.session))[0]).toMatchObject({ sender: "codex-2", text: "Ready" });
    store.handoff(driver.session, "codex-2", "Take over");
    expect((await call("team_inbox")).success).toBe(true);
    expect((await call("team_accept")).success).toBe(true);
    expect((await call("team_assign", task)).success).toBe(true);
    const status = store.status();
    expect(status.driver).toBe("codex-2");
    expect(status.units[0]).toMatchObject({ id: "codex", role: "reviewer", files: task.files, task: task.task });
  });

  test("switching threads releases the driver role and isolates the next session's inbox", async () => {
    const peer = store.join("claude", undefined, "Check the build");
    start("old");
    expect((await call("team_claim")).success).toBe(true);
    store.send(peer.session, "codex", "old task");
    start("new");
    expect(store.status().driver).toBeNull();
    store.send(peer.session, "codex", "new task");
    expect((await call("team_inbox", {}, "old")).success).toBe(false);
    const inbox = JSON.parse((await call("team_inbox")).contentItems[0].text);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ sender: "claude", text: "new task" });
  });
});
