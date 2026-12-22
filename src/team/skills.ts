/** Procedures that need a room. Name, description and text follow the Agent
 * Skills format. The texts name no client, because any unit may drive. */
export interface Skill {
  name: string;
  /** What it does and when to use it. Agents choose by this alone. */
  description: string;
  text: string;
}

const seats = `Check team_status. Only the driver can seat others. If nobody drives, claim
   the role. If another unit drives, send it the request or ask for a handoff, and
   stop here unless you become the driver. A message doesn't start a driver that
   has not started yet. Then ask the user to open it or to make you the driver.
   - Seat units that are free. One to three seats are enough.
   - An assignment replaces the unit's current one, so leave out a unit with an
     unfinished task, even if it looks idle. Leave out one that waits for the
     user or whose mail is stalled as well. Say in your report who was left out.
   - An assignment starts a unit that has not started yet.
   - If nobody can take a seat, use your own subagents if you have any. Tell the
     user that no teammate took part.`;

const waiting = `Do work that doesn't depend on the answers. Handle each report as it comes in.
   When you have nothing else to do, look at team_status. A seat that isn't
   working and leaves its mail unread may get no reminders, and silence doesn't
   wake you. Wait for it with team_inbox for a few minutes at most, then go on
   without it and say so. To wait for the others, end your turn if you have
   reminders: true.`;

const seated = `Answer the driver once per request. Then end your turn if team_status shows
reminders: true. Otherwise wait with team_inbox for a last question, for a few
minutes at most.`;

const panel: Skill = {
  name: "panel",
  description: "Independent review of a finished change by the other units in the room, one seat each. "
    + "Use when the user asks the team for a review or a second opinion, "
    + "or before you ask teammates to check a nontrivial change.",
  text: `# Panel review

You drive this. Each other unit gets at most one seat, as a read-only reviewer.
A seat works alone or with its own subagents and assigns nobody.

## Before you ask
1. Know whose change it is. Finish, test and review your own first, because a
   panel checks work that you believe is done. A change that the user only asked
   to have reviewed stays as it is, through the whole review.
2. Note what the change must do, in the user's words. Reviewers judge against
   that, not against your summary of the code.

## Seat the reviewers
3. ${seats}
4. Assign each seat with team_assign as reviewer. All seats get the same facts.
   With more than one, give each its own emphasis, for example behavior and edge
   cases to one, tests and failure paths to another. The brief holds:
   - the requirement, and the command that shows the change, such as a diff
     against the base branch;
   - what to check, what is out of scope and which commands the seat may run;
   - the report it owes you in one team_send: at most six findings, most severe
     first. Each has a severity (blocker, major or minor), the file and line, the
     input that shows it and a fix, and is marked verified or suspected;
   - that "no findings" is a good answer.
5. ${waiting}
   Don't edit the files under review meanwhile.

## Use the findings
6. Check every finding yourself. Reproduce it or trace it in the code. Note why
   you reject one. If the change is yours or the user asked for fixes, fix what
   you confirm, with a test that fails without the fix. Otherwise propose the
   fixes in your report and skip to it.
7. Tell each seat what you changed and ask it to verify that. Now only blockers
   and majors count. Wait as in step 5.
8. Stop after two rounds of corrections, when only minor points remain, or when
   you and a seat still disagree.

## Report to the user
Lead with the verdict. Then say what was found and fixed, what is left and why,
where you disagreed, and who reviewed.

## If you hold a seat
Read the requirement first, then the change. Edit nothing. Prefer evidence to
opinion: run what you may run and name the input that breaks.
${seated}`,
};

const proposals: Skill = {
  name: "proposals",
  description: "Independent proposals from the other units before a design decision, merged into one recommendation. "
    + "Use when the user asks the team to brainstorm, compare options or design something, "
    + "or before a significant architectural change.",
  text: `# Proposals

You drive this. Nothing gets built or installed while it runs. Each other unit
gets at most one seat, as a read-only reviewer, and assigns nobody.

1. Write down the question in the user's words, the limits they set and what
   exists today, with the files that show it.
2. ${seats}
3. Assign each seat with team_assign as reviewer, before you share your own view.
   With more than one, give each its own emphasis so that the answers differ.
   Ask for one team_send with two parts:
   - facts, checked with its own client and tools, each marked verified or
     assumed;
   - a proposal: the options it weighed, what it would build, what it would leave
     out, and the smallest first step that is useful by itself.
4. Research your own part and settle your position before you read theirs.
   ${waiting}
5. Merge. Keep disagreements visible, and note the facts that nobody verified.
6. Send the merged design to every seat once. Ask for its weakest point and for
   what to cut. Wait as in step 4. Change the design where the critique holds.
7. Present the conclusion first, then the design, what you left out and why, and
   what is still unverified. End with one question and your recommendation.
   Build nothing before the user agrees.

## If you hold a seat
Think for yourself. Don't guess what the driver prefers. Say what you checked and
what you assume.
${seated}`,
};

const catchUp: Skill = {
  name: "catch-up",
  description: "Briefing on where the room stands: what needs the user, what is done, what is in progress and what is blocked. "
    + "Use when the user asks for a catch-up or the status of the room, or returns after time away.",
  text: `# Catch-up

Any unit can do this, driver or not. Assign nothing and change no files for it.

1. Check team_status and read team_inbox until it is empty. Reading removes a
   message for good. Results and open decisions belong in the briefing. Do the
   work that a message asks for after it.
2. Look at each unit's state, task, status and unread mail:
   - asking: it waits for the user in its own terminal.
   - not started: nothing is wrong. It starts when it gets an assignment.
   - blocked: only if its mail is stalled or it says so. A new task without
     progress is still waiting to start.
3. Look at the workspace: uncommitted files, commits that are not pushed, and the
   last test result that you know of. Don't run long checks for a briefing.
4. Tell the user, in this order and in plain words:
   - what needs them: each open decision with your recommendation, and each unit
     that waits for them, by name;
   - what is done, and how it was checked;
   - what is in progress, and who has it;
   - what is blocked, and why.
   One line per item is enough. Leave out empty parts. Say what you couldn't
   see, and mark what a unit only claims.`,
};

export const SKILLS: readonly Skill[] = [panel, proposals, catchUp];

/** What an agent sees before it reads a skill. */
export function skillList() {
  return SKILLS.map(({ name, description }) => ({ name, description }));
}

/** Reads a skill by its exact name, never by a path. */
export function skillText(name: unknown) {
  const found = SKILLS.find(skill => skill.name === name);
  if (!found) throw new Error(`No such room skill. Choose one of: ${SKILLS.map(skill => skill.name).join(", ")}.`);
  return found.text;
}
