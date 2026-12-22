import { BUILTINS } from "./clients";
import type { RoomView } from "./dashboard";
import { agentRole, clean, palette, undelivered, type Agent } from "./room-sidebar";
import type { Session } from "./sessions";

/** A piece of a line. With a key, it is an action named by its first word. */
export interface Part { text: string; color?: string; bold?: boolean; background?: string; key?: string }
export type Hit = (key: string, x: number, width: number) => void;

const { cell, ink, muted, accent, amber, red, bg, focus, well } = palette;
const size = (part: Part) => Bun.stringWidth(clean(part.text));

/** One line with a left and a right side. The leftmost parts on the right go
 * first when space runs out, and `hit` learns where each action ended up. */
export function spread(left: Part[], right: Part[], width: number, background: string, hit?: Hit) {
  const wanted = left.reduce((n, part) => n + size(part), 0);
  const shown = [...right];
  const taken = () => shown.reduce((n, part) => n + size(part) + 3, 0);
  while (shown.length && wanted + taken() > width) shown.shift();
  let line = "";
  let x = 0;
  const put = (part: Part, room = size(part)) => {
    const { text, color = ink, bold, key } = part;
    const on = part.background ?? background;
    if (key) {
      const name = text.split(" ")[0].length;
      line += cell(text.slice(0, name), name, accent, on, true) + cell(text.slice(name), room - name, color === ink ? muted : color, on);
      hit?.(key, x, room);
    } else line += cell(text, room, color, on, bold);
    x += room;
  };
  let free = width - taken();
  for (const part of left) {
    const room = Math.min(size(part), free);
    if (room < 1) break;
    put(part, room);
    free -= room;
  }
  line += cell("", free, ink, background);
  x += free;
  for (const part of shown) {
    line += cell("", 3, ink, background);
    x += 3;
    put(part);
  }
  return line;
}

export function wrap(text: string, width: number, limit: number) {
  const parts = Bun.wrapAnsi(clean(text), width, { hard: true }).split("\n");
  return parts.slice(0, limit).map((part, i) => i === limit - 1 && parts.length > limit ? part + "…" : part);
}

/** Time since `at`, or "" within the first minute and for an unknown time. */
export function since(at: number | undefined) {
  const minutes = at ? Math.floor((Date.now() - at) / 60_000) : 0;
  if (minutes < 1) return "";
  return minutes < 60 ? minutes + "m" : minutes < 1440 ? Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d";
}

/** How this session began, for an agent that has not said what it does. */
export function origin(session: Session | undefined) {
  if (!session) return "Runs in its own terminal";
  const chat = session.recovery === "resume" ? "Saved chat" : session.recovery === "fresh" ? "Fresh chat" : "";
  if (session.mode === "background") return chat ? chat + ", works on demand" : "Works on demand";
  return chat || "Terminal";
}

/** Rules, box edges and wide gaps, but never a repeated character in text. */
const slack = /([\u2500-\u259f])\1{3,}| {8,}|(?<=^\s*)([-=_*~])\2{7,}(?=\s*$)/g;

/** A client draws for the full window. Take the slack out of its layout before
 * wrapping what is still too long for the panel. */
function reflow(row: string, width: number) {
  let line = clean(row).trimEnd();
  for (let over; (over = Bun.stringWidth(line) - width) > 0;) {
    const run = [...line.matchAll(slack)].sort((a, b) => b[0].length - a[0].length)[0];
    if (!run) break;
    line = line.slice(0, run.index) + line.slice(run.index + Math.min(over, run[0].length - 3));
  }
  if (Bun.stringWidth(line) <= width) return [line];
  // Continue below the text of a bullet or prompt, not below its mark.
  const lead = line.match(/^ {0,8}(?:[^\p{L}\p{N}\s] )?/u)![0];
  const indent = Bun.stringWidth(lead);
  return Bun.wrapAnsi(line.slice(lead.length), width - indent, { hard: true }).split("\n")
    .map((part, i) => (i ? " ".repeat(indent) : lead) + part);
}

/** The end of the agent's own screen, or why there is none. */
function screenOf(agent: Agent, session: Session | undefined, screen: string[], width: number, height: number) {
  const lines: string[] = [];
  for (const row of screen) for (const line of reflow(row, width)) {
    if (line || lines.at(-1)) lines.push(line);
  }
  if (lines.length) {
    const end = lines.slice(-height);
    return end[0] ? end : end.slice(1);
  }
  return wrap(agent.stopped ? "Stopped. Press Enter to start it again with its saved chat."
    : agent.state === "not started" ? "Starts when you open it or when the driver gives it work."
    : session?.mode === "terminal" ? "Press Enter to open its terminal."
    : session ? "Works in the background. The driver gives it tasks."
    : "Runs in a terminal of its own.", width, height);
}

/** The lines that an agent needs to show what it asks. */
export const asked = 13;

/** Everything about the selected agent, the most urgent first, and a view of
 * its terminal if that fits below. `listed` means that the list next to it
 * already shows its activity in full. */
export function agentPanel(room: RoomView, agent: Agent, screen: string[], { width, height, background = bg, listed, detail }:
  { width: number; height: number; background?: string; listed: boolean; detail: 1 | 2 | 3 }, target: (line: number, ...hit: Parameters<Hit>) => void) {
  const lines: string[] = [];
  const session = room.sessions.find(s => s.id === agent.id);
  const builtin = BUILTINS.includes(agent.client);
  const label = room.labels?.get(agent.id);
  const role = agentRole(agent, room.driver);
  const blank = () => lines.push(cell("", width, ink, background));
  const hit: Hit = (...at) => target(lines.length, ...at);
  const text = (value: string, color: string, limit: number, bold = false) => {
    for (const part of wrap(value, width, limit)) lines.push(cell(part, width, color, background, bold));
  };
  // Long lines are hard to follow, however wide the window is.
  const measure = Math.min(width - 10, 96);
  const field = (name: string, values: string[], color = ink) => {
    for (const [i, value] of values.entries()) lines.push(cell(i ? "" : name, 10, muted, background) + cell(value, width - 10, color, background));
  };
  const actions: Part[] = !agent.stopped && !session ? [] : [
    ...(agent.stopped ? [] : [{ text: "L Label", key: "l" }]),
    ...(builtin ? [{ text: "P Permissions", key: "p" }] : []),
    ...(agent.stopped || agent.id === room.driver ? [] : [{ text: "D Make driver", key: "d" }]),
    { text: agent.stopped ? "X Remove" : "X Stop", key: "x" },
  ];
  lines.push(spread([{ text: label ?? agent.id, bold: true, color: palette.white },
    ...(label ? [{ text: "  " + agent.id, color: muted }] : []),
    ...(role.word ? [{ text: "  " + role.word, color: role.color }] : [])], actions, width, background, hit));
  // The reason says what to do. Keep it whole in a narrow pane.
  if (agent.wake) text("! " + agent.wake, undelivered(agent) ? red : ink, detail, true);
  else if (agent.unread) {
    text(`${agent.unread} unread. ` + (session?.reminders ? "AgentBridge reminds it at its next prompt." : "Ask it to check its inbox."), muted, 1);
  }
  const top = lines.length;
  if (detail > 2) blank();
  if (agent.task) field("Task", wrap(agent.task, measure, detail > 2 ? 8 : detail + 2));
  if (agent.status && !listed) field("Update", wrap(agent.status, measure, [2, 5, 8][detail - 1]));
  if (agent.files.length) field("Files", wrap(agent.files.join(", "), measure, detail));
  if (agent.capabilities.length) {
    const most = detail > 2 ? 8 : 3;
    const offers = agent.capabilities.length > most
      ? [...agent.capabilities.slice(0, most - 1), `and ${agent.capabilities.length - most + 1} more`] : agent.capabilities;
    field("Offers", offers);
    if (agent.listed === "earlier") field("", ["Listed in its last session"], muted);
  }
  const limited = room.pinned?.has(agent.id);
  if (agent.access === "full") field("Access", [limited ? "Full, limited from its next start" : "Full"]);
  else if (agent.access || limited) field("Access", ["Its own permissions" + (limited ? ", also with AGENTBRIDGE_SAFE=0" : "")]);
  if (session?.recovery || session?.mode === "background") field("Chat", [origin(session)]);
  if (!builtin) lines.push(cell("Its tools: abg team, abg team inbox", width, muted, background));
  // Leave out a view that would only show the client's own input line. The
  // question of an agent that waits matters more than what else is known.
  const asking = agent.state === "asking";
  if (asking && height - top >= 10 && lines.length > height - 14) lines.length = top;
  const rows = height - lines.length - 2;
  if (rows < 8) return lines;
  blank();
  const bar = asking ? amber : focus;
  const color = asking ? well : ink;
  const enter = agent.stopped ? "Enter to start" : session?.mode !== "terminal" ? "" : asking ? "Enter to answer" : "Enter to open";
  const strip = [{ text: "  " + (asking ? "Waiting for your answer" : "Terminal"), color, bold: true }];
  if (enter) target(lines.length, "\r", 0, width);
  lines.push(spread(strip, enter ? [{ text: enter + "  ", color, bold: asking }] : [], width, bar));
  const shown = screenOf(agent, session, screen, width - 4, rows - 2);
  const inset = (value = "") => {
    if (enter) target(lines.length, "\r", 0, width);
    lines.push(cell("", 2, ink, well) + cell(value, width - 4, asking ? ink : muted, well) + cell("", 2, ink, well));
  };
  inset();
  for (let i = 0; i < rows - 1; i++) inset(shown[i]);
  return lines;
}
