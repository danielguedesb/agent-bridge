import { readFileSync } from "node:fs";
import { atomicWriteJson } from "./atomic-json";
import type { RoomToolResult } from "./codex-room";

export type DynamicToolHandler = (name: string, args: unknown, valid: () => boolean) => Promise<RoomToolResult>;

type Tool = { name: string; description: string; inputSchema: unknown };

/**
 * Codex remembers dynamic tools per thread. Track ownership separately for
 * each set so a local team cannot intercept a caller's remote room tools,
 * or vice versa, including after a daemon restart.
 */
export class CodexToolGroup {
  readonly pending = new Set<number>();
  readonly threads = new Set<string>();
  handler?: DynamicToolHandler;
  enabled: () => boolean = () => true;
  readonly tools: Tool[];

  constructor(tools: Tool[], private file: string) {
    this.tools = tools.map(tool => ({ ...tool, type: "function" }));
    try {
      const ids = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(ids)) {
        for (const id of ids.slice(-500)) if (typeof id === "string") this.threads.add(id);
      }
    } catch { /* No registrations yet. */ }
  }

  offers(name?: string) {
    return this.tools.some(tool => tool.name === name);
  }

  register(proxyId: number, threadId: string | undefined, log: (msg: string) => void) {
    if (!this.pending.delete(proxyId) || typeof threadId !== "string" || !threadId) return;
    this.threads.add(threadId);
    if (this.threads.size > 500) this.threads.delete(this.threads.values().next().value!);
    try {
      atomicWriteJson(this.file, [...this.threads], { mode: 0o600 });
    } catch {
      log("Could not save tool registrations. Use --new after restarting.");
    }
  }
}
