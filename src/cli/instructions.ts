import { accessSync, closeSync, constants, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteText } from "../atomic-json";
import { AGENTS_MD_SECTION, CLAUDE_MD_SECTION, MARKER_ID } from "../collaboration-content";
import { upsertMarkedSection } from "../marker-section";

const files = { "CLAUDE.md": CLAUDE_MD_SECTION, "AGENTS.md": AGENTS_MD_SECTION };

// Client launches run in arbitrary checkouts. Never follow a project link,
// replace a special file, or decode invalid bytes into replacement characters.
function updateFile(path: string, section: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  let existing = "";
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("expected a regular file without symbolic or hard links");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      existing = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } finally { closeSync(fd); }
    if (existing.includes("\0")) throw new Error("expected a UTF-8 text file");
  }
  const updated = upsertMarkedSection(existing, MARKER_ID, section);
  if (updated === existing) return "unchanged (section already up to date)";
  if (stat) {
    if (!(stat.mode & 0o222)) throw new Error("file is read-only");
    accessSync(path, constants.W_OK);
  }
  atomicWriteText(path, updated, { mode: stat ? stat.mode & 0o777 : undefined });
  if (!existing) return "created with collaboration section";
  return existing.includes(`<!-- ${MARKER_ID}:start -->`) ? "updated collaboration section" : "appended collaboration section";
}

/** Shared by explicit initialization and local room startup. */
export function writeCollaborationSections(projectRoot: string): string[] {
  return Object.entries(files).map(([name, section]) => {
    try {
      return `${name}: ${updateFile(join(projectRoot, name), section)}`;
    } catch (error) {
      return `${name}: skipped — ${error instanceof Error ? error.message : String(error)}`;
    }
  });
}

export function prepareRoomInstructions(cwd: string) {
  for (const result of writeCollaborationSections(cwd)) {
    if (result.includes(": skipped")) console.warn(`[agentbridge] ${cwd}/${result}`);
  }
}
