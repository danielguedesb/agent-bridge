import { describe, expect, test } from "bun:test";
import { TEAM_INSTRUCTIONS } from "../collaboration-content";
import { SKILLS, skillList, skillText } from "../team/skills";
import { resultText, TEAM_TOOLS } from "../team/tools";

const names = ["panel", "proposals", "catch-up"];
const tool = TEAM_TOOLS.find(({ name }) => name === "team_skill")!;
/** Line breaks are layout, not content. */
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("room skills", () => {
  test("each has what the Agent Skills format needs and fits into one tool result", () => {
    expect(SKILLS.map(({ name }) => name)).toEqual(names);
    for (const { name, description, text } of SKILLS) {
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(description).toContain("Use when");
      expect(text).toStartWith("# ");
      expect(text.length).toBeLessThan(4000);
    }
  });

  test("the texts name no client and only tools that exist", () => {
    const tools = TEAM_TOOLS.map(({ name }) => name);
    for (const { description, text } of SKILLS) {
      const words = description + "\n" + text;
      expect(words).not.toMatch(/\b(Claude|Codex|agy|Antigravity|Gemini|GPT)\b/i);
      for (const name of words.match(/\bteam_\w+/g) ?? []) expect(tools).toContain(name);
    }
  });

  test("whoever seats teammates takes no work away, and a seat neither edits nor delegates", () => {
    for (const name of ["panel", "proposals"]) {
      const text = flat(skillText(name));
      expect(text).toContain("An assignment replaces the unit's current one, so leave out a unit with an unfinished task, even if it looks idle");
      expect(text).toContain("Only the driver can seat others.");
      expect(text).toContain("stop here unless you become the driver");
      // Silence wakes nobody, so the driver never yields to a seat without reminders.
      expect(text).toContain("leaves its mail unread may get no reminders, and silence doesn't wake you. Wait for it with team_inbox for a few minutes at most, then go on without it and say so.");
      expect(text).toMatch(/Wait as in step [45]\./);
      expect(text).toContain("as a read-only reviewer");
      expect(text).toContain("assigns nobody");
      expect(text).toContain("If nobody can take a seat");
      // A seat outside a room terminal gets no reminder for the next question.
      expect(text).toContain("Answer the driver once per request. Then end your turn if team_status shows reminders: true. Otherwise wait");
    }
    expect(flat(skillText("panel"))).toContain("Stop after two rounds of corrections");
    expect(flat(skillText("proposals"))).toContain("Build nothing before the user agrees.");
  });

  test("a request for a review alone changes nothing", () => {
    const text = flat(skillText("panel"));
    expect(text).toContain("A change that the user only asked to have reviewed stays as it is");
    expect(text).toContain("If the change is yours or the user asked for fixes, fix what you confirm");
    expect(text).toContain("Otherwise propose the fixes in your report");
  });

  test("a briefing starts no work and loses no message", () => {
    const text = flat(skillText("catch-up"));
    expect(text).toContain("Assign nothing and change no files");
    expect(text).toContain("Results and open decisions belong in the briefing. Do the work that a message asks for after it.");
    expect(text).toContain("A new task without progress is still waiting to start.");
  });

  test("the list leaves the texts out, and only an exact name reads one", () => {
    expect(skillList()).toEqual(SKILLS.map(({ name, description }) => ({ name, description })));
    for (const name of ["Panel", "panel ", "../panel", "panel/SKILL.md", "", undefined, null, 1, ["panel"], { name: "panel" }, "constructor"]) {
      expect(() => skillText(name)).toThrow("No such room skill. Choose one of: panel, proposals, catch-up.");
    }
  });

  test("agents hear about each skill before they need one, and get it as Markdown", () => {
    for (const name of names) {
      expect(TEAM_INSTRUCTIONS).toContain("`" + name + "`");
      expect(tool.description).toContain(name + " (");
    }
    expect(flat(TEAM_INSTRUCTIONS)).toContain("read the matching skill with `team_skill` (`abg team skill [NAME]` in the shell)");
    expect(tool.inputSchema).toMatchObject({ properties: { name: { enum: names } }, required: [] });
    expect(resultText(skillText("panel"))).toStartWith("# Panel review\n");
    expect(resultText([])).toBe("[]");
  });
});
