import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ClaudeAdapter } from "../claude-adapter";
import { TeamStore } from "../team/store";
import { TeamConnection } from "../team/tools";

describe("local team MCP", () => {
  let dir: string;
  let store: TeamStore;
  const clients: Client[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "abg-mcp-"));
    store = new TeamStore(dir);
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function connect(...args: string[]) {
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, "..", "cli.ts"), "team", "mcp", ...args],
      cwd: dir,
      env: { HOME: dir, AGENTBRIDGE_MANUAL: "1", AGENTBRIDGE_STATE_DIR: dir },
    }));
    return client;
  }

  test("two standalone clients coordinate over stdio and disconnect independently", async () => {
    const worker = await connect("one", "claude");
    const reviewer = await connect("two", "claude");
    const names = (await worker.listTools()).tools.map(t => t.name).sort();
    expect(names).toEqual(["team_accept", "team_assign", "team_claim", "team_handoff", "team_inbox", "team_send", "team_status", "team_update"]);
    await worker.callTool({ name: "team_claim", arguments: { goal: "Review output" } });
    expect(store.status().driver).toBe("one");
    const denied = await reviewer.callTool({ name: "team_claim" });
    expect(denied.isError).toBe(true);
    await worker.callTool({ name: "team_assign", arguments: { to: "two", role: "reviewer", task: "Check formatting", files: ["report.md"] } });
    const inbox = await reviewer.callTool({ name: "team_inbox" });
    expect(JSON.stringify(inbox.content)).toContain("Check formatting");
    await reviewer.callTool({ name: "team_update", arguments: { capabilities: ["lint"], status: "Reviewed" } });
    await reviewer.callTool({ name: "team_send", arguments: { to: "one", text: "Looks good" } });
    expect(store.status().units[1]).toMatchObject({ role: "reviewer", capabilities: ["lint"], status: "Reviewed" });
    expect(JSON.stringify((await worker.callTool({ name: "team_inbox" })).content)).toContain("Looks good");
    await worker.callTool({ name: "team_handoff", arguments: { to: "two", reason: "Coordinate next change" } });
    await reviewer.callTool({ name: "team_inbox" });
    await reviewer.callTool({ name: "team_accept" });
    expect(store.status().driver).toBe("two");
    await reviewer.close();
    expect(store.status()).toMatchObject({ driver: null, units: [{ id: "one" }] });
    await worker.close();
    expect(store.status().units).toEqual([]);
  });

  test("Claude cancellation and reconnect keep an old inbox wait from draining new messages", async () => {
    const team = new TeamConnection(dir, "claude", () => {});
    const sender = store.join("codex");
    try {
      team.connect();
      team.connect();
      expect(store.status().units).toHaveLength(2);
      const adapter = new ClaudeAdapter(join(dir, "bridge.log"), { team });
      const handler = (adapter as any).server._requestHandlers.get("tools/call");
      const controller = new AbortController();
      const request = { method: "tools/call", params: { name: "team_inbox", arguments: { waitSeconds: 2 } } };
      const pending = handler(request, { signal: controller.signal });
      controller.abort();
      store.send(sender.session, "claude", "first");
      expect((await pending).isError).toBe(true);
      expect(await team.call("team_inbox")).toMatchObject([{ text: "first" }]);
      const old = team.call("team_inbox", { waitSeconds: 2 });
      team.disconnect();
      team.connect();
      store.send(sender.session, "claude", "second");
      await expect(old).rejects.toThrow("cancelled");
      expect(await team.call("team_inbox")).toMatchObject([{ text: "second" }]);
    } finally {
      team.disconnect();
    }
  });
});
