import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assignmentPrompt, clientArgs, clientEnv, DIR, kickoff, SESSION } from "../team/clients";

const session = "11111111-2222-4333-8444-555555555555";
const title = { title: { type: "command", command: '"$AGENTBRIDGE_CLI" __agy_title' } };
let root: string;
let safe: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "abg-clients-"));
  safe = process.env.AGENTBRIDGE_SAFE;
  delete process.env.AGENTBRIDGE_SAFE;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (safe === undefined) delete process.env.AGENTBRIDGE_SAFE;
  else process.env.AGENTBRIDGE_SAFE = safe;
});

const room = () => ({ root, env: { [DIR]: "/tmp/room", [SESSION]: session } });

test("agy gets the team MCP server from a private plugin, outside the project", () => {
  const args = clientArgs("agy", ["--no-server"], "Check inbox", title, room());
  const workspace = join(root, "agy");
  // Native permissions stay as they are unless the operator asks otherwise.
  expect(args).toEqual(["--no-server", "--add-dir", workspace, "--settings", JSON.stringify(title), "-i", "Check inbox"]);
  const plugin = join(workspace, ".agents", "plugins", "agentbridge");
  expect(JSON.parse(readFileSync(join(plugin, "plugin.json"), "utf8"))).toEqual({ name: "agentbridge", version: "1.0.0" });
  // agy names this server agentbridge_team. Its child needs only its own session.
  expect(JSON.parse(readFileSync(join(plugin, "mcp_config.json"), "utf8"))).toEqual({
    mcpServers: { team: {
      command: process.execPath, args: [resolve(Bun.main), "team", "mcp"],
      env: { [DIR]: "/tmp/room", [SESSION]: session },
    } },
  });
  if (process.platform !== "win32") {
    expect(statSync(join(plugin, "mcp_config.json")).mode & 0o777).toBe(0o600);
    expect(statSync(plugin).mode & 0o777).toBe(0o700);
  }
});

test("the agy permission bypass also covers the team tools, and nothing else", () => {
  process.env.AGENTBRIDGE_SAFE = "0";
  const args = clientArgs("agy", ["--no-server"], undefined, title, room());
  expect(args.slice(0, 4)).toEqual(["--dangerously-skip-permissions", "--no-server", "--add-dir", join(root, "agy")]);
  expect(JSON.parse(args[5])).toEqual({ permissions: { allow: ["mcp(agentbridge_team/*)"] }, ...title });
  // The terminal sandbox and the mode are the operator's choice.
  expect(args[5]).not.toMatch(/sandbox|agentMode|toolPermission|command\(/i);
  expect(clientArgs("agy", ["--safe"], undefined, title, room())[3]).toBe(JSON.stringify(title));
  // A native permission choice suppresses the bypass and with it the rule.
  expect(clientArgs("agy", ["--mode", "plan"], undefined, title, room()).at(-1)).toBe(JSON.stringify(title));
});

test("agy outside a room keeps its plain arguments", () => {
  expect(clientArgs("agy", ["--mode", "plan"])).toEqual(["--mode", "plan"]);
  expect(clientArgs("agy", [], "Go")).toEqual(["-i", "Go"]);
});

test("agy prompts name the team tools first and keep the shell fallback", () => {
  for (const prompt of [kickoff("agy", true), kickoff("agy", false), assignmentPrompt("agy")]) {
    expect(prompt.indexOf("team_status")).toBeGreaterThan(-1);
    expect(prompt.indexOf("team_status")).toBeLessThan(prompt.indexOf("abg team"));
  }
  expect(kickoff("agy", true)).toContain("abg team claim GOAL");
  expect(assignmentPrompt("agy")).toContain("team_send (or abg team send ID TEXT)");
  expect(assignmentPrompt("codex")).not.toContain("abg team");
});

test("only the room terminal's own prompt promises reminders", () => {
  const reminded = "AgentBridge reminds you when mail arrives. When you are only waiting for a teammate, end your turn.";
  for (const client of ["claude", "codex", "agy"]) {
    // A standalone abg run shares the launch prompt and has no owner to remind it.
    for (const driver of [true, false]) {
      expect(kickoff(client, driver)).not.toContain("AgentBridge reminds you");
      expect(kickoff(client, driver)).toContain("`team_status` shows `reminders: true`");
    }
    expect(assignmentPrompt(client)).toEndWith(reminded);
  }
});

test("a client never inherits its launcher's daemon identity", () => {
  process.env.AGENTBRIDGE_CONTROL_PORT = "4502";
  try {
    const env = clientEnv("/tmp/room", { session, id: "agy" });
    expect(env).toMatchObject({ [DIR]: "/tmp/room", [SESSION]: session, AGENTBRIDGE_UNIT: "agy" });
    expect(env.AGENTBRIDGE_CONTROL_PORT).toBeUndefined();
  } finally {
    delete process.env.AGENTBRIDGE_CONTROL_PORT;
  }
});
