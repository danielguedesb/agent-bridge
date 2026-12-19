import { describe, expect, test } from "bun:test";
import { RESUME_PROMPT } from "../budget/resume-prompt";

describe("RESUME_PROMPT", () => {
  test("points Codex at checkpoint next steps and DONE stop marker", () => {
    expect(RESUME_PROMPT).toContain("The quota window has reset");
    expect(RESUME_PROMPT).toContain(".agent/checkpoint.md");
    expect(RESUME_PROMPT).toContain("Next steps");
    expect(RESUME_PROMPT).toContain("DONE");
  });
});
