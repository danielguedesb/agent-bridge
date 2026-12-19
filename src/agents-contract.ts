import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { upsertMarkedSection } from "./marker-section";
import { AGENTS_MD_SECTION, MARKER_ID } from "./collaboration-content";

export interface AgentsContractCheck {
  /** Whether the AgentBridge contract block in AGENTS.md is present and current. */
  fresh: boolean;
  /** Whether an AGENTS.md file exists at all. */
  exists: boolean;
  /** Human-readable summary suitable for a single stderr nudge line. */
  message: string;
}

/**
 * Read-only check of the AgentBridge contract in AGENTS.md.
 *
 * Classic Codex startup must not create, rewrite, or block on project files.
 */
export function checkAgentsMdContract(cwd: string): AgentsContractCheck {
  const path = join(cwd, "AGENTS.md");
  const exists = existsSync(path);

  let content = "";
  if (exists) {
    try {
      content = readFileSync(path, "utf-8");
    } catch {
      // Unreadable file → treat as stale, but never throw from a startup check.
      return {
        fresh: false,
        exists,
        message: "Cannot read AGENTS.md. Check permissions and run `abg init --instructions`.",
      };
    }
  }

  const fresh = isFreshAgentsMdContract(content);
  if (fresh) {
    return { fresh: true, exists, message: "AGENTS.md AgentBridge contract is up to date" };
  }

  return {
    fresh: false,
    exists,
    message: exists
      ? "Run `abg init --instructions` to refresh the AgentBridge section in AGENTS.md."
      : "AGENTS.md is missing. Run `abg init --instructions` to add team guidance.",
  };
}

export function isFreshAgentsMdContract(content: string): boolean {
  try {
    return upsertMarkedSection(content, MARKER_ID, AGENTS_MD_SECTION) === content;
  } catch {
    // Malformed markers should prompt a repair without blocking startup.
    return false;
  }
}
