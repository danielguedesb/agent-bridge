import { describe, expect, test } from "bun:test";
import { upsertMarkedSection } from "../marker-section";

const SECTION_ID = "TestSection";
const START = `<!-- ${SECTION_ID}:start -->`;
const END = `<!-- ${SECTION_ID}:end -->`;

describe("upsertMarkedSection", () => {
  test("case 1: empty content → creates block with markers", () => {
    const result = upsertMarkedSection("", SECTION_ID, "Hello World");
    expect(result).toBe(`${START}\nHello World\n${END}\n`);
  });

  test("case 1: whitespace-only content → creates block with markers", () => {
    const result = upsertMarkedSection("  \n  \n", SECTION_ID, "Hello World");
    expect(result).toBe(`${START}\nHello World\n${END}\n`);
  });

  test("case 2: existing content without markers → appends block", () => {
    const existing = "# My Project\n\nSome content here.\n";
    const result = upsertMarkedSection(existing, SECTION_ID, "New section");
    expect(result).toBe(
      `# My Project\n\nSome content here.\n\n${START}\nNew section\n${END}\n`,
    );
  });

  test("case 2: existing content without trailing newline → adds newline before block", () => {
    const existing = "# My Project\n\nSome content here.";
    const result = upsertMarkedSection(existing, SECTION_ID, "New section");
    expect(result).toBe(
      `# My Project\n\nSome content here.\n\n${START}\nNew section\n${END}\n`,
    );
  });

  test("case 3: existing content with markers → replaces between markers", () => {
    const existing = `# My Project\n\n${START}\nOld content\n${END}\n\n## Footer\n`;
    const result = upsertMarkedSection(existing, SECTION_ID, "Updated content");
    expect(result).toBe(
      `# My Project\n\n${START}\nUpdated content\n${END}\n\n## Footer\n`,
    );
  });

  test("case 3: replaces even when section content is identical", () => {
    const section = "Same content";
    const existing = `${START}\n${section}\n${END}\n`;
    const result = upsertMarkedSection(existing, SECTION_ID, section);
    // Should return identical content (no change)
    expect(result).toBe(existing);
  });

  test("preserves content before and after markers", () => {
    const before = "# Title\n\nParagraph.\n\n";
    const after = "\n\n## Other Section\n\nMore text.\n";
    const existing = `${before}${START}\nOLD\n${END}${after}`;
    const result = upsertMarkedSection(existing, SECTION_ID, "NEW");
    expect(result).toBe(`${before}${START}\nNEW\n${END}${after}`);
  });

  test("different section IDs don't interfere", () => {
    const existing = `<!-- Other:start -->\nKeep this\n<!-- Other:end -->\n`;
    const result = upsertMarkedSection(existing, SECTION_ID, "New block");
    // Should append (no matching markers for TestSection)
    expect(result).toContain("Keep this");
    expect(result).toContain(START);
    expect(result).toContain("New block");
  });

  test("leaves inline, quoted and indented examples untouched", () => {
    for (const example of [
      `Use \`${START}\` and \`${END}\` to mark instructions.`,
      `Example: ${START}\nKeep this\n${END}`,
      `${START}\nKeep this\n${END} is the closing marker.`,
      `> ${START}\n> Keep this\n> ${END}`,
      `    ${START}\n    Keep this\n    ${END}`,
    ]) {
      expect(() => upsertMarkedSection(example, SECTION_ID, "NEW")).toThrow(/Malformed .* markers/);
    }
  });

  test("rejects markers inside backtick and tilde fences, including nested examples", () => {
    for (const opening of ["```markdown", "  ~~~md", "````\n```", "~~~~\n~~~", "~~~\n```"]) {
      const example = `${opening}\r\n${START}\r\nKeep this\r\n${END}\r\n${opening.trim().slice(0, 3)}`;
      expect(() => upsertMarkedSection(example, SECTION_ID, "NEW")).toThrow(/Malformed .* markers/);
    }
    expect(() => upsertMarkedSection("```\nunfinished", SECTION_ID, "NEW")).toThrow(/unfinished/);
  });

  test("updates standalone markers after a closed example and preserves the BOM and CRLF", () => {
    for (const prefix of ["\uFEFF", "  ~~~md\r\nexample\r\n~~~~  \r\n", "```js\r\nfoo()\r\n```\r\n"]) {
      const original = `${prefix}${START}\r\nold\r\n${END}\r\nFooter`;
      const updated = upsertMarkedSection(original, SECTION_ID, "NEW");
      expect(updated).toBe(`${prefix}${START}\r\nNEW\r\n${END}\r\nFooter`);
      expect(upsertMarkedSection(updated, SECTION_ID, "NEW")).toBe(updated);
    }
  });

  test("malformed: orphan start marker → throws instead of silently appending", () => {
    // User manually deleted the end marker. A naive append would create a second
    // start marker, and the next call would splice out content in between.
    const existing = `# Title\n${START}\nOld notes\n## Other Section\nUser content\n`;
    expect(() => upsertMarkedSection(existing, SECTION_ID, "NEW")).toThrow(
      /Malformed .* markers/,
    );
  });

  test("malformed: orphan end marker → throws", () => {
    const existing = `# Title\nUser content\n${END}\nMore content\n`;
    expect(() => upsertMarkedSection(existing, SECTION_ID, "NEW")).toThrow(
      /Malformed .* markers/,
    );
  });

  test("malformed: end marker before start marker → throws", () => {
    // Pathological case from git merge or manual editing — markers out of order.
    // Silently splicing here reverses slice direction and destroys content.
    const existing = `# Title\n${END}\nUser notes\n${START}\nOld block\n`;
    expect(() => upsertMarkedSection(existing, SECTION_ID, "NEW")).toThrow(
      /Malformed .* markers/,
    );
  });
});
