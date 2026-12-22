import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ClaudeAdapter } from "../claude-adapter";
import { DIR, SESSION } from "../team/clients";
import { skillList, skillText } from "../team/skills";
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
    expect(names).toEqual(["team_accept", "team_assign", "team_claim", "team_handoff", "team_inbox", "team_send", "team_skill", "team_status", "team_update"]);
    await worker.callTool({ name: "team_claim", arguments: { goal: "Review output" } });
    expect(store.status().driver).toBe("one");
    const denied = await reviewer.callTool({ name: "team_claim" });
    expect(denied.isError).toBe(true);
    await worker.callTool({ name: "team_assign", arguments: { to: "two", role: "reviewer", task: "Check formatting", files: ["report.md"] } });
    const inbox = await reviewer.callTool({ name: "team_inbox" });
    expect(JSON.stringify(inbox.content)).toContain("Check formatting");
    const asked = async (client: Client) => {
      const { isError, content } = await client.callTool({ name: "team_status" }) as { isError?: boolean; content: Array<{ text: string }> };
      expect(isError).toBeFalsy();
      const status = JSON.parse(content[0].text);
      expect(status.units).toHaveLength(2);
      return Object.keys(status)[0] === "capabilitiesRequest";
    };
    expect(await asked(reviewer)).toBe(true);
    await reviewer.callTool({ name: "team_update", arguments: { capabilities: ["lint"], status: "Reviewed" } });
    expect([await asked(reviewer), await asked(worker)]).toEqual([false, true]);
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

  test("room skills list and read by name without changing the team", async () => {
    const client = await connect("one");
    const before = store.status();
    const read = async (args?: Record<string, unknown>) => {
      const { isError, content } = await client.callTool({ name: "team_skill", arguments: args });
      return { isError, text: (content as { text: string }[])[0].text };
    };
    expect(await read()).toEqual({ isError: undefined, text: JSON.stringify(skillList()) });
    expect(await read({ name: "panel" })).toEqual({ isError: undefined, text: skillText("panel") });
    for (const name of ["unknown", "../panel", "", null]) {
      expect(await read({ name })).toEqual({ isError: true, text: "Error: No such room skill. Choose one of: panel, proposals, catch-up." });
    }
    expect(store.status()).toEqual(before);
  });

  test("a server whose identity was inherited outside its room answers every tool with the reason", async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "abg-mcp-project-")));
    const other = realpathSync(mkdtempSync(join(tmpdir(), "abg-mcp-other-")));
    try {
      writeFileSync(join(dir, "workspace.json"), JSON.stringify({
        project, cwd: project, name: "main", branch: null, base: null, commit: null, dir,
      }));
      const driver = store.join("claude");
      const peer = store.join("codex");
      store.claim(driver.session, "Fix checkout");
      store.send(peer.session, driver.id, "tests passed");
      const before = JSON.stringify(store.status());
      const serve = async (cwd: string) => {
        const client = new Client({ name: "test", version: "1" });
        clients.push(client);
        await client.connect(new StdioClientTransport({
          command: process.execPath,
          args: [join(import.meta.dir, "..", "cli.ts"), "team", "mcp"],
          cwd, env: { HOME: dir, [DIR]: dir, [SESSION]: driver.session },
        }));
        return client;
      };
      const stray = await serve(other);
      const reason = `inherited the identity of the room in ${project} but runs in ${other}.`;
      expect(stray.getInstructions()).toContain(reason);
      expect(stray.getInstructions()).not.toContain("team_inbox");
      for (const [name, args] of [
        ["team_status", {}], ["team_inbox", {}], ["team_send", { to: peer.id, text: "work for the other project" }],
        ["team_update", { status: "Elsewhere" }], ["team_assign", { to: peer.id, role: "worker", task: "Other work", files: ["src"] }],
        ["team_handoff", { to: peer.id, reason: "Take over" }], ["team_claim", {}], ["team_accept", {}],
      ] as const) {
        const result = await stray.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(reason);
      }
      await stray.close();
      expect(JSON.stringify(store.status())).toBe(before);
      expect(store.status(peer.session).units.map(unit => unit.unread)).toEqual([1, 0]);
      // The room's own client and anything it starts in the checkout keep the tools.
      const own = await serve(project);
      expect(own.getInstructions()).toContain("team_inbox");
      expect(JSON.stringify((await own.callTool({ name: "team_inbox" })).content)).toContain("tests passed");
      await own.close();
      // A client may start the server in the folder where the unit's terminal staged it.
      const staged = join(other, "launch", "client", ".agents", "plugins", "agentbridge");
      mkdirSync(staged, { recursive: true });
      mkdirSync(join(dir, "terminals"));
      writeFileSync(join(dir, "terminals", driver.session + ".json"), JSON.stringify({ id: driver.id, socket: join(other, "launch", "pty") }));
      const fromStage = await serve(staged);
      const status = await fromStage.callTool({ name: "team_status" }) as { content: Array<{ text: string }> };
      expect(JSON.parse(status.content[0].text).self).toBe(driver.id);
      await fromStage.close();
      expect(store.status().units.map(unit => unit.id)).toEqual([driver.id, peer.id]);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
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
