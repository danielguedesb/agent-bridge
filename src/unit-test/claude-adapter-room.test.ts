import { describe, expect, test } from "bun:test";
import { ClaudeAdapter } from "../claude-adapter";

// The MCP Server stores wrapped request handlers in a Map keyed by JSON-RPC method.
// Invoking them directly drives ListTools / CallTool without a transport (same seam
// as claude-adapter-resume.test.ts).
function callTool(adapter: any, name: string, args?: Record<string, unknown>) {
  const handler = adapter.server._requestHandlers.get("tools/call");
  return handler({ method: "tools/call", params: { name, arguments: args ?? {} } }, {});
}

const textOf = (res: any) => res.content.map((c: any) => c.text).join("\n");

describe("room_say MCP tool — agent → room (§5)", () => {
  function withSender() {
    const adapter = new ClaudeAdapter() as any;
    const calls: Array<{ text: string; mentions?: string[] }> = [];
    adapter.setRoomMessageSender(async (text: string, mentions?: string[]) => {
      calls.push({ text, mentions });
      return { success: true };
    });
    return { adapter, calls };
  }

  test("all=true maps to the wildcard mention ['*'] (@all)", async () => {
    const { adapter, calls } = withSender();
    const res = await callTool(adapter, "room_say", { text: "Heads up", all: true });
    expect(res.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].mentions).toEqual(["*"]);
    expect(textOf(res)).toContain("@all");
  });

  test("to=[ids] maps straight to mentions (specific @, not owner-gated here)", async () => {
    const { adapter, calls } = withSender();
    await callTool(adapter, "room_say", { text: "Take a look", to: ["bob@x.com", "carol@x.com"] });
    expect(calls[0].mentions).toEqual(["bob@x.com", "carol@x.com"]);
  });

  test("all wins over to (takes precedence)", async () => {
    const { adapter, calls } = withSender();
    await callTool(adapter, "room_say", { text: "x", to: ["bob@x.com"], all: true });
    expect(calls[0].mentions).toEqual(["*"]);
  });

  test("no to/all → undefined mentions (plain room broadcast)", async () => {
    const { adapter, calls } = withSender();
    await callTool(adapter, "room_say", { text: "Hello everyone" });
    expect(calls[0].mentions).toBeUndefined();
  });

  test("empty/whitespace text is rejected and the sender is NOT called", async () => {
    const { adapter, calls } = withSender();
    const res = await callTool(adapter, "room_say", { text: "   " });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a non-string / empty member in `to` is rejected before sending", async () => {
    const { adapter, calls } = withSender();
    const res = await callTool(adapter, "room_say", { text: "hi", to: ["bob@x.com", ""] });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a sender failure (e.g. not in a room) surfaces as an error to the agent", async () => {
    const adapter = new ClaudeAdapter() as any;
    adapter.setRoomMessageSender(async () => ({ success: false, error: "No room connected. Room bridge is inactive." }));
    const res = await callTool(adapter, "room_say", { text: "hi" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("No room connected");
  });

  test("no sender registered → clean error, never a throw", async () => {
    const adapter = new ClaudeAdapter() as any;
    const res = await callTool(adapter, "room_say", { text: "hi" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("bridge not initialized");
  });
});

describe("room_members MCP tool — room roster (§5)", () => {
  test("renders the roster and marks the owner + self", async () => {
    const adapter = new ClaudeAdapter() as any;
    adapter.setRoomMembersProvider(async () => ({
      members: ["alice@x.com", "bob@x.com", "carol@x.com"],
      ownerId: "alice@x.com",
      self: "bob@x.com",
    }));
    const res = await callTool(adapter, "room_members", {});
    const t = textOf(res);
    expect(t).toContain("Room members (3)");
    expect(t).toContain("alice@x.com (owner)");
    expect(t).toContain("bob@x.com (you)");
    expect(t).toContain("carol@x.com"); // a plain member has no tag
    expect(t).toContain("Only the owner (alice@x.com) can use @all");
  });

  test("self that is ALSO the owner is tagged with both", async () => {
    const adapter = new ClaudeAdapter() as any;
    adapter.setRoomMembersProvider(async () => ({
      members: ["alice@x.com", "bob@x.com"],
      ownerId: "alice@x.com",
      self: "alice@x.com",
    }));
    expect(textOf(await callTool(adapter, "room_members", {}))).toContain("alice@x.com (owner, you)");
  });

  test("a transport failure (null) reports unavailable, never throws", async () => {
    const adapter = new ClaudeAdapter() as any;
    adapter.setRoomMembersProvider(async () => null);
    const res = await callTool(adapter, "room_members", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("temporarily unavailable");
  });

  test("an error result (e.g. not in a room) reports the reason", async () => {
    const adapter = new ClaudeAdapter() as any;
    adapter.setRoomMembersProvider(async () => ({ members: null, ownerId: null, self: null, error: "No room connected. Check login and room mapping." }));
    const res = await callTool(adapter, "room_members", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("No room connected");
  });

  test("an empty room renders a no-members notice", async () => {
    const adapter = new ClaudeAdapter() as any;
    adapter.setRoomMembersProvider(async () => ({ members: [], ownerId: "", self: "" }));
    expect(textOf(await callTool(adapter, "room_members", {}))).toContain("no members");
  });

  test("no provider registered → clean error, never a throw", async () => {
    const adapter = new ClaudeAdapter() as any;
    const res = await callTool(adapter, "room_members", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("bridge not initialized");
  });
});
