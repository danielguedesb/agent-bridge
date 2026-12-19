const NEXT_STEP =
  'Continue unfinished work from "Next steps" in .agent/checkpoint.md. When finished, stop and mark DONE.';

export const RESUME_PROMPT = `The quota window has reset. ${NEXT_STEP}`;

/**
 * Claude-side resume directive (PR4 channel push). Unlike the Codex variant
 * (injected as a turn), this is delivered as a channel notification carrying a
 * stable `resumeId`. The daemon re-pushes it until Claude acks via the
 * `ack_resume` MCP tool, so the wording MUST make clear the ack means RECEIVED
 * (call it immediately), NOT FINISHED — a long task (>60s) would otherwise keep
 * triggering re-pushes if Claude waited until completion to ack.
 */
export function claudeResumePrompt(resumeId: string): string {
  return (
    `The quota window has reset. Call ack_resume(resume_id="${resumeId}", status="resumed") immediately ` +
    `to acknowledge receipt before starting work. ${NEXT_STEP}`
  );
}
