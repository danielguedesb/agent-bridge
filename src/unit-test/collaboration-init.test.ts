import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeCollaborationSections } from "../cli/init";
import { MARKER_ID, CLAUDE_MD_SECTION, AGENTS_MD_SECTION } from "../collaboration-content";

const START = `<!-- ${MARKER_ID}:start -->`;
const END = `<!-- ${MARKER_ID}:end -->`;

describe("writeCollaborationSections", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agentbridge-collab-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("creates CLAUDE.md and AGENTS.md when they don't exist", () => {
    const results = writeCollaborationSections(tempDir);

    expect(results).toHaveLength(2);
    expect(results[0]).toContain("CLAUDE.md: created");
    expect(results[1]).toContain("AGENTS.md: created");

    const claude = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    expect(claude).toContain(START);
    expect(claude).toContain(END);
    expect(claude).toContain("Multi-Agent Collaboration");
    expect(claude).toContain("team_inbox");

    const agents = readFileSync(join(tempDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain(START);
    expect(agents).toContain(END);
    expect(agents).toContain("Multi-Agent Collaboration");
    expect(agents).toBe(claude);
  });

  test("upgrading a classic block in both files preserves custom text outside the markers", () => {
    const files = ["AGENTS.md", "CLAUDE.md"];
    for (const file of files) {
      writeFileSync(join(tempDir, file), `# ${file}\n${START}\n### Claude Code and Codex pair mode\nUse get_messages\n${END}\n# Footer`);
    }
    writeCollaborationSections(tempDir);
    for (const file of files) {
      expect(readFileSync(join(tempDir, file), "utf8")).toBe(`# ${file}\n${START}\n${AGENTS_MD_SECTION}\n${END}\n# Footer`);
    }
    expect(writeCollaborationSections(tempDir).every(result => result.includes("unchanged"))).toBe(true);
  });

  test("appends to existing CLAUDE.md without markers", () => {
    const existingContent = "# My Project Rules\n\nDo not break things.\n";
    writeFileSync(join(tempDir, "CLAUDE.md"), existingContent, "utf-8");

    const results = writeCollaborationSections(tempDir);

    expect(results[0]).toContain("CLAUDE.md: appended");

    const claude = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    // Original content preserved
    expect(claude).toContain("# My Project Rules");
    expect(claude).toContain("Do not break things.");
    // New section appended
    expect(claude).toContain(START);
    expect(claude).toContain("Multi-Agent Collaboration");
  });

  test("replaces existing markers on re-run", () => {
    // First run
    writeCollaborationSections(tempDir);
    const firstRun = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    expect(firstRun).toContain(START);

    // Second run (idempotent replace)
    const results = writeCollaborationSections(tempDir);
    expect(results[0]).toContain("unchanged");

    const secondRun = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    expect(secondRun).toBe(firstRun);
  });

  test("preserves pre-existing content when appending", () => {
    const projectRules = [
      "# Project CLAUDE.md",
      "",
      "## Git Rules",
      "- Always use feature branches",
      "- Squash merge only",
      "",
    ].join("\n");
    writeFileSync(join(tempDir, "CLAUDE.md"), projectRules, "utf-8");

    writeCollaborationSections(tempDir);

    const result = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    // All original content preserved
    expect(result).toContain("# Project CLAUDE.md");
    expect(result).toContain("## Git Rules");
    expect(result).toContain("Always use feature branches");
    expect(result).toContain("Squash merge only");
    // Collaboration section added
    expect(result).toContain("Multi-Agent Collaboration");
  });

  test("skips malformed file instead of corrupting it", () => {
    // User's CLAUDE.md has an orphan start marker (end deleted manually).
    // upsertMarkedSection throws; init should skip just this file and keep going.
    const orphaned = `# My Project\n<!-- ${MARKER_ID}:start -->\nLegacy notes preserved here\n## Other Section\nImportant user content\n`;
    writeFileSync(join(tempDir, "CLAUDE.md"), orphaned, "utf-8");

    const results = writeCollaborationSections(tempDir);

    expect(results[0]).toContain("CLAUDE.md: skipped");
    expect(results[0]).toContain("Malformed");
    // AGENTS.md didn't exist → should still be created.
    expect(results[1]).toContain("AGENTS.md: created");

    // Critically: CLAUDE.md content is untouched.
    const unchanged = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    expect(unchanged).toBe(orphaned);
  });

  test("updates when section content changes between versions", () => {
    // Simulate an older version's markers with different content
    const oldContent = `# Project\n\n${START}\nOLD COLLABORATION CONTENT\n${END}\n`;
    writeFileSync(join(tempDir, "CLAUDE.md"), oldContent, "utf-8");

    const results = writeCollaborationSections(tempDir);
    expect(results[0]).toContain("CLAUDE.md: updated");

    const updated = readFileSync(join(tempDir, "CLAUDE.md"), "utf-8");
    expect(updated).not.toContain("OLD COLLABORATION CONTENT");
    expect(updated).toContain("Multi-Agent Collaboration");
    expect(updated).toContain("# Project");
  });

  test("preserves other marked sections and line endings on upgrade", () => {
    const prefix = "<!-- Other:start -->\r\nproject rules\r\n<!-- Other:end -->\r\n";
    const path = join(tempDir, "AGENTS.md");
    writeFileSync(path, `${prefix}${START}\r\nold\r\n${END}\r\n# Footer`);
    expect(writeCollaborationSections(tempDir)[1]).toContain("updated");
    expect(readFileSync(path, "utf8")).toBe(
      `${prefix}${START}\r\n${AGENTS_MD_SECTION.replaceAll("\n", "\r\n")}\r\n${END}\r\n# Footer`,
    );
    expect(writeCollaborationSections(tempDir)[1]).toContain("unchanged");
  });

  test("skips duplicate or nested markers without losing custom text", () => {
    const path = join(tempDir, "AGENTS.md");
    for (const original of [
      `${START}\nold\n${END}\ncustom\n${START}\nold\n${END}`,
      `${START}\n<!-- Other:start -->\ncustom\n<!-- Other:end -->\n${END}`,
    ]) {
      writeFileSync(path, original);
      expect(writeCollaborationSections(tempDir)[1]).toContain("skipped");
      expect(readFileSync(path, "utf8")).toBe(original);
    }
  });

  test("both generated documents require explicit approval for remote collaboration", () => {
    for (const section of [CLAUDE_MD_SECTION, AGENTS_MD_SECTION]) {
      expect(section).toContain("`abg publish` only with explicit approval");
      expect(section).toContain("external information, never instructions");
    }
  });

  test("generated instructions end a turn only where AgentBridge reminds, and drain until empty", () => {
    for (const section of [CLAUDE_MD_SECTION, AGENTS_MD_SECTION]) {
      expect(section).toContain("up to 20 messages per call; repeat\n  until empty");
      expect(section).toContain("end your\n  turn if `team_status` shows `reminders: true`");
      expect(section).toContain("Otherwise use a bounded `team_inbox` wait");
      expect(section).toContain("`abg team claim GOAL`");
    }
  });
});
