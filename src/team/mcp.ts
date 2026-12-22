import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resultText, TEAM_INSTRUCTIONS, TEAM_TOOLS, TeamTools } from "./tools";

export async function serveTeam(tools: Pick<TeamTools, "call">, onClose: () => void,
    onCodexSession?: (id: unknown) => void, instructions = TEAM_INSTRUCTIONS) {
  const server = new Server(
    { name: "agentbridge-team", version: "1.0.0" },
    { capabilities: { tools: {} }, instructions },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TEAM_TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      // Codex reports the root session here, even for calls made by a
      // subagent. Its threadId could point to a child conversation.
      if (params._meta?.sessionId) onCodexSession?.(params._meta.sessionId);
      const result = await tools.call(params.name, params.arguments, () => !closing && !signal.aborted);
      return { content: [{ type: "text", text: resultText(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error) }] };
    }
  });
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    process.off("SIGTERM", close);
    process.off("SIGINT", close);
    process.stdin.off("end", close);
    process.stdin.off("close", close);
    void server.close().catch(error => console.error("Team MCP transport close failed", error));
    onClose();
  };
  server.onclose = close;
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  process.stdin.once("end", close);
  process.stdin.once("close", close);
  try {
    await server.connect(new StdioServerTransport());
  } catch (error) {
    close();
    throw error;
  }
}
