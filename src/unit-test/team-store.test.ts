import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamStore } from "../team/store";
import { TEAM_TOOLS, TeamTools, teamStatus } from "../team/tools";

describe("pair team", () => {
  let dir: string;
  let store: TeamStore;
  let peer: TeamStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "abg-store-"));
    store = new TeamStore(dir);
    peer = new TeamStore(dir);
  });

  afterEach(() => {
    peer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("old rooms acquire the later columns once and preserve existing units", () => {
    const legacy = mkdtempSync(join(dir, "legacy-"));
    const db = new Database(join(legacy, "team.sqlite"));
    try {
      db.exec(`CREATE TABLE units (
        session TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, client TEXT NOT NULL,
        pid INTEGER NOT NULL, status TEXT NOT NULL DEFAULT ''
      )`);
      db.run("INSERT INTO units VALUES ('existing', 'codex', 'codex', ?, 'Reviewing')", [process.pid]);
    } finally { db.close(); }
    const migrated = TeamStore.existing(legacy)!;
    try {
      expect(migrated.status().units[0]).toMatchObject({ id: "codex", status: "Reviewing", wake: "", state: "", access: "", listed: "never" });
      migrated.setWake("existing", "Paused");
    } finally { migrated.close(); }
    const reopened = new TeamStore(legacy);
    try {
      expect(reopened.status().units[0]).toMatchObject({ status: "Reviewing", wake: "Paused" });
    } finally { reopened.close(); }
  });

  test("delivery status is bounded, independent of progress and safe under contention or a stale session", () => {
    const a = store.join("codex");
    peer.update(a.session, "Reading logs");
    const wake = "x".repeat(119) + "📋";
    expect(store.setWake(a.session, wake + "x")).toBe(true);
    expect(store.setWake(a.session, wake)).toBe(true);
    const blocker = new Database(join(dir, "team.sqlite"));
    try {
      blocker.exec("BEGIN EXCLUSIVE");
      expect(store.setWake(a.session, "")).toBe(false);
    } finally { blocker.close(); }
    expect(peer.status().units[0]).toMatchObject({ status: "Reading logs", wake });
    expect(store.setWake(a.session, "")).toBe(true);
    expect(peer.status().units[0].wake).toBe("");
    store.leave(a.session);
    peer.join("codex", a.id);
    expect(store.setWake(a.session, "Stale owner")).toBe(false);
    expect(peer.status().units[0].wake).toBe("");
    expect(() => store.unread(a.session)).toThrow("ended");
  });

  test("unread bounds follow the oldest unconsumed message across capped inbox calls", async () => {
    const a = store.join("claude");
    const b = peer.join("codex");
    const tools = new TeamTools(peer, b.session);
    const empty = { count: 0, oldest: 0, latest: 0 };
    expect(peer.unread(b.session)).toEqual(empty);
    store.send(a.session, b.id, "first");
    const first = store.latestMessageId(b.session);
    peer.send(b.session, a.id, "separate inbox");
    for (let i = 1; i <= 20; i++) store.send(a.session, b.id, String(i));
    const latest = store.latestMessageId(b.session);
    expect(peer.unread(b.session)).toEqual({ count: 21, oldest: first, latest });
    expect(await tools.call("team_inbox")).toHaveLength(20);
    expect(store.unread(b.session)).toEqual({ count: 1, oldest: latest, latest });
    expect(await tools.call("team_inbox")).toMatchObject([{ id: latest, text: "20" }]);
    expect(await tools.call("team_inbox")).toEqual([]);
    expect(store.unread(b.session)).toEqual(empty);
    expect(store.unread(a.session).count).toBe(1);
    const description = TEAM_TOOLS.find(t => t.name === "team_inbox")!.description;
    expect(description).toContain("20 messages per call");
    expect(description).toContain("until it returns []");
    // Clients can skip the operator's approval on the word of these hints.
    // Reading mail removes it, and a claim, an assignment or an update can
    // replace what was there, so none of them may call itself harmless.
    const hints = (field: "readOnlyHint" | "destructiveHint" | "openWorldHint") =>
      TEAM_TOOLS.filter(t => t.annotations[field]).map(t => t.name);
    expect(hints("readOnlyHint")).toEqual(["team_status", "team_skill"]);
    expect(hints("destructiveHint")).toEqual(["team_claim", "team_handoff", "team_accept", "team_assign", "team_update", "team_inbox"]);
    expect(hints("openWorldHint")).toEqual([]);
  });

  test("only a changed goal clears all inboxes and delivery warnings along with assignments", async () => {
    const a = store.join("claude", undefined, "Review");
    const b = peer.join("codex");
    store.claim(a.session);
    store.assign(a.session, b.id, "reviewer", [], "Check old goal");
    store.handoff(a.session, b.id, "Old proposal");
    peer.send(b.session, a.id, "Old result");
    store.setWake(b.session, "Paused");
    store.setGoal("Review");
    expect(peer.status().units[1]).toMatchObject({ wake: "Paused", unread: 2 });
    store.setGoal("Build");
    expect(peer.status()).toMatchObject({ goal: "Build", driver: a.id, handoff: null });
    expect(peer.status().units[1]).toMatchObject({ role: "unassigned", wake: "", unread: 0 });
    expect(await peer.inbox(b.session)).toEqual([]);
    expect(await store.inbox(a.session)).toEqual([]);
  });

  test("a first goal keeps the mail that was queued before it, and its delivery status", async () => {
    const a = store.join("claude");
    const b = peer.join("codex");
    peer.send(b.session, a.id, "Ready before the goal");
    store.setWake(a.session, "stalled: 1 unread after 3 reminders");
    store.claim(a.session, "Build");
    expect(store.status()).toMatchObject({ goal: "Build", units: [{ unread: 1, wake: "stalled: 1 unread after 3 reminders" }, {}] });
    expect((await store.inbox(a.session)).map(message => message.text)).toEqual(["Ready before the goal"]);
  });

  test("the driver rewords the goal as the work progresses, and assignments and mail stay", async () => {
    const a = store.join("claude", undefined, "Fix the retries");
    const b = peer.join("codex");
    store.claim(a.session);
    store.assign(a.session, b.id, "reviewer", ["src/pay.ts"], "Check the retries");
    peer.send(b.session, a.id, "Found one");
    const tools = new TeamTools(store, a.session);
    expect(await tools.call("team_update", { goal: "Fix the retries and the error text" }))
      .toMatchObject({ goal: "Fix the retries and the error text", driver: a.id });
    expect(peer.status()).toMatchObject({
      goal: "Fix the retries and the error text", goalUpdate: { by: a.id },
      units: [{ unread: 1 }, { role: "reviewer", task: "Check the retries", unread: 1 }],
    });
    await expect(new TeamTools(peer, b.session).call("team_update", { goal: "Mine", status: "x" })).rejects.toThrow("Only the current driver");
    expect(peer.status().units[1].status).toBe("Assigned");
    store.setGoal("Something new");
    expect(peer.status()).toMatchObject({ goalUpdate: { by: null }, units: [{ unread: 0 }, { role: "unassigned", unread: 0 }] });
    // An older build changes the goal without saying who did.
    const db = new Database(join(dir, "team.sqlite"));
    try { db.run("UPDATE goal SET text = 'From an older build'"); } finally { db.close(); }
    expect(peer.status()).toMatchObject({ goal: "From an older build", goalUpdate: null });
  });

  test("whoever takes the vacant driver role can replace a goal that is out of date", () => {
    const a = store.join("claude", undefined, "Yesterday's work");
    const b = peer.join("codex");
    store.claim(a.session, "Today's work");
    expect(peer.status()).toMatchObject({ goal: "Today's work", driver: a.id, goalUpdate: { by: a.id } });
    expect(() => peer.claim(b.session, "Mine")).toThrow("already active");
    expect(peer.status().goal).toBe("Today's work");
  });

  test("a saved agent's list outlives its session until the next one writes its own", () => {
    const slot = "11111111-2222-4333-8444-555555555555";
    const list = () => store.status().units.map(({ capabilities, listed }) => ({ capabilities, listed }));
    const first = store.join("codex");
    store.bindConversation(first.session, slot, "/work");
    expect(list()).toEqual([{ capabilities: [], listed: "never" }]);
    store.update(first.session, undefined, ["Linear: read issues"]);
    expect(list()).toEqual([{ capabilities: ["Linear: read issues"], listed: "now" }]);
    // A published skill names its folder, and plugin folders are deep.
    const skill = "skill release-notes /" + "deep/".repeat(40);
    store.update(first.session, undefined, [skill]);
    expect(list()[0].capabilities).toEqual([skill]);
    store.update(first.session, undefined, ["Linear: read issues"]);
    store.leave(first.session);
    const second = peer.join("codex");
    expect(list()).toEqual([{ capabilities: [], listed: "never" }]);
    peer.bindConversation(second.session, slot, "/work");
    expect(list()).toEqual([{ capabilities: ["Linear: read issues"], listed: "earlier" }]);
    // An empty list is an answer as well.
    peer.update(second.session, undefined, []);
    expect(list()).toEqual([{ capabilities: [], listed: "now" }]);
    // A different agent in the same place inherits nothing.
    store.leave(second.session);
    const other = store.join("claude", "codex");
    store.bindConversation(other.session, slot, "/work");
    expect(list()).toEqual([{ capabilities: [], listed: "never" }]);
  });

  test("team_status asks only the caller for its list, until this session sends one", async () => {
    const slot = "11111111-2222-4333-8444-555555555555";
    const a = store.join("claude");
    const b = peer.join("codex");
    peer.bindConversation(b.session, slot, "/work");
    const claude = new TeamTools(store, a.session);
    const codex = new TeamTools(peer, b.session);
    const asked = async (tools: TeamTools) => "capabilitiesRequest" in (await tools.call("team_status") as object);
    // It comes first, before a long list of units.
    const [[key, request]] = Object.entries(await claude.call("team_status") as object);
    expect(key).toBe("capabilitiesRequest");
    // Real clients were tried with these words. Without "[] if none" and
    // "defer", an agent whose tools still load wipes its earlier list.
    expect(request).toBe("Include capabilities in your next team_update this turn. Name a few distinctive tools or logins and what they offer. Mark unverified access. Use skill NAME FOLDER for skills. Send [] if none are useful. If still loading, defer. Shell equivalent is abg team capabilities [ITEMS...].");
    // Asking changes nothing: no mail, no list. A status alone is no answer.
    await claude.call("team_update", { status: "Reading" });
    expect(await asked(claude)).toBe(true);
    expect(store.status().units.map(u => [u.listed, u.unread])).toEqual([["never", 0], ["never", 0]]);
    // The operator has no list to send.
    expect(await teamStatus(store)).not.toHaveProperty("capabilitiesRequest");
    // An empty list is an answer, and it answers for nobody else.
    await claude.call("team_update", { capabilities: [] });
    expect(await asked(claude)).toBe(false);
    expect(await asked(codex)).toBe(true);
    await codex.call("team_update", { status: "Ready", capabilities: ["Linear: read issues"] });
    expect(await asked(codex)).toBe(false);
    // The next session is asked again and keeps the earlier list until it answers.
    peer.leave(b.session);
    const next = peer.join("codex");
    peer.bindConversation(next.session, slot, "/work");
    const returning = new TeamTools(peer, next.session);
    await returning.call("team_update", { status: "Tools still loading" });
    expect(await asked(returning)).toBe(true);
    expect(store.status().units[1]).toMatchObject({ capabilities: ["Linear: read issues"], listed: "earlier" });
  });

  test("an oversized message is refused with the limit and what to do instead", async () => {
    const a = store.join("claude");
    const b = peer.join("codex");
    expect(() => store.send(a.session, b.id, "x".repeat(4001))).toThrow(/4000 characters.*4001.*Nothing was sent.*digest/);
    expect(await peer.inbox(b.session)).toEqual([]);
    expect(TEAM_TOOLS.find(t => t.name === "team_send")!.description).toContain("4000");
  });

  test("team_status tells a session whether its room terminal reminds it", async () => {
    const a = store.join("claude");
    const b = peer.join("codex");
    // A standalone session has no terminal owner. It checks for itself.
    expect((await teamStatus(store, a.session)).reminders).toBe(false);
    mkdirSync(join(dir, "terminals"));
    writeFileSync(join(dir, "terminals", a.session + ".json"), JSON.stringify({ reminders: true }));
    writeFileSync(join(dir, "terminals", b.session + ".json"), JSON.stringify({ mode: "background", reminders: false }));
    expect((await teamStatus(store, a.session)).reminders).toBe(true);
    expect((await teamStatus(peer, b.session)).reminders).toBe(false);
    expect(await teamStatus(store)).not.toHaveProperty("reminders");
  });

  test("overlong messages report their lengths and limits without returning their contents", () => {
    const a = store.join("claude");
    const b = peer.join("codex");
    expect(() => store.send(a.session, b.id, "x".repeat(4001))).toThrow(/4000.*4001/);
    expect(() => store.update(a.session, "x".repeat(501))).toThrow(/500.*501/);
    expect(() => store.send(a.session, b.id, "")).toThrow(/4000.*0\./);
    expect(store.unread(b.session).count).toBe(0);
  });

  test("mutation replies are compact and only peers' tasks are shortened in team_status", async () => {
    const a = store.join("claude");
    const b = peer.join("codex");
    const driver = new TeamTools(store, a.session);
    const reviewer = new TeamTools(peer, b.session);
    const goal = "Review the build";
    const ack = { self: a.id, goal, driver: a.id, handoff: null };
    expect(await driver.call("team_claim", { goal })).toEqual(ack);
    const own = "a".repeat(4000);
    const other = "b".repeat(199) + "📋" + " rest";
    store.assign(a.session, a.id, "worker", [], own);
    store.assign(a.session, b.id, "reviewer", [], other);
    expect(await reviewer.call("team_update", { status: "Reading" })).toEqual({ ...ack, self: b.id });
    const reason = "Ready";
    const proposed = await driver.call("team_handoff", { to: b.id, reason });
    expect(proposed).toEqual({ ...ack, handoff: { from: a.id, to: b.id, reason, at: expect.any(Number) } });
    expect(await reviewer.call("team_accept")).toEqual({ ...ack, self: b.id, driver: b.id });
    expect(await driver.call("team_status")).toMatchObject({
      units: [{ task: own }, { task: "b".repeat(199) + "📋…", status: "Reading" }],
    });
    expect(await reviewer.call("team_status")).toMatchObject({ units: [{ task: "a".repeat(200) + "…" }, { task: other }] });
    expect((await teamStatus(store)).units.map(u => u.task)).toEqual([own, other]);
    expect(store.status(a.session).units.map(u => u.task)).toEqual([own, other]);
  });

  test("repeated clients have separate names, statuses, capabilities and inboxes", async () => {
    const a = store.join("claude", undefined, "Fix the build");
    const b = peer.join("claude");
    const c = peer.join("agy", "tests");
    expect([a.id, b.id, c.id]).toEqual(["claude", "claude-2", "tests"]);
    expect(() => store.join("claude", b.id)).toThrow("already active");
    expect(() => store.join("custom", "all")).toThrow("reserved");
    expect(() => store.join("custom", "bad/id")).toThrow("64");
    expect(() => store.join("codex", undefined, "Another task")).toThrow("already has a goal");
    peer.update(b.session, "Reading logs", ["terminal", "terminal"]);
    peer.update(b.session, undefined, ["terminal", "debugger"]);
    expect(() => peer.update(b.session, "Lost my status", [false])).toThrow();
    expect(store.send(a.session, b.id, "private")).toEqual({ queued: [b.id] });
    expect(peer.send(c.session, "all", "broadcast")).toEqual({ queued: [a.id, b.id] });
    const status = store.status(a.session);
    expect(status.driver).toBeNull();
    expect(status.self).toBe(a.id);
    expect(status.goal).toBe("Fix the build");
    expect(status.units.map(u => u.unread)).toEqual([1, 2, 0]);
    expect(status.units[1]).toMatchObject({ status: "Reading logs", capabilities: ["terminal", "debugger"] });
    expect(JSON.stringify(status)).not.toContain(a.session);
    expect(JSON.stringify(status)).not.toContain("private");
    const lastId = store.latestMessageId(b.session);
    const messages = await peer.inbox(b.session);
    expect(messages.map(m => [m.sender, m.text])).toEqual([[a.id, "private"], [c.id, "broadcast"]]);
    expect(lastId).toBe(messages[1].id);
    expect(store.latestMessageId(b.session)).toBe(0);
    expect(await store.inbox(c.session)).toEqual([]);
    expect((await store.inbox(a.session)).map(m => m.text)).toEqual(["broadcast"]);
  });

  test("hundreds of logical members can share a room without echoing a broadcast", async () => {
    const units = Array.from({ length: 300 }, () => store.join("client"));
    const { queued } = store.send(units[0].session, "all", "Check the latest scope");
    expect(new Set(queued).size).toBe(299);
    expect(await peer.inbox(units[0].session)).toEqual([]);
    expect((await peer.inbox(units[299].session))[0].sender).toBe("client");
    expect(store.status().units.filter(u => u.unread === 1)).toHaveLength(298);
    expect(store.disconnectAll()).toBe(300);
  });

  test("a single driver controls assignments and agreed handoffs, the operator can override", async () => {
    const a = store.join("codex");
    const b = peer.join("agy");
    const c = peer.join("claude");
    expect(() => store.claim(a.session)).toThrow("objective");
    store.claim(a.session, "Fix the build");
    expect(() => peer.claim(b.session)).toThrow("already active");
    expect(() => peer.assign(b.session, b.id, "worker", [], "ignore driver")).toThrow("Only");
    expect(() => peer.handoff(c.session, b.id, "self promotion")).toThrow("Only");
    store.handoff(a.session, b.id, "Use your debugger");
    expect(peer.status()).toMatchObject({ driver: a.id, handoff: { from: a.id, to: b.id, reason: "Use your debugger" } });
    expect(peer.hasPendingWork(b.session)).toBe(true);
    expect(() => peer.accept(c.session)).toThrow("No pending");
    expect((await peer.inbox(b.session))[0].text).toContain("Use your debugger");
    peer.accept(b.session);
    expect(peer.hasPendingWork(b.session)).toBe(false);
    expect(store.status()).toMatchObject({ driver: b.id, handoff: null, lastHandoff: { from: a.id, to: b.id, reason: "Use your debugger" } });
    expect((await store.inbox(a.session))[0].text).toContain("Accepted");
    expect(() => store.assign(a.session, c.id, "reviewer", [], "review")).toThrow("Only");
    peer.handoff(b.session, a.id, "Review done");
    store.setDriver(c.id);
    expect(() => store.accept(a.session)).toThrow("No pending");
    expect(store.status()).toMatchObject({ driver: c.id, handoff: null, lastHandoff: { from: b.id, reason: "Operator override" } });
  });

  test("overlapping work cannot wake an idle client, but reviewers can read worker files", async () => {
    const a = store.join("codex", "driver", "Fix build");
    const b = peer.join("other");
    const c = store.join("codex");
    store.claim(a.session);
    store.assign(a.session, a.id, "worker", ["src/"], "Refactor");
    const result = store.assign(a.session, b.id, "worker", ["./src\\index.ts", "src/index.ts"], "Wire entrypoint");
    expect(result).toEqual({ assigned: null, overlaps: [{ id: a.id, files: ["src"] }] });
    expect(peer.hasPendingWork(b.session)).toBe(false);
    expect(peer.latestMessageId(b.session)).toBe(0);
    expect(store.assign(a.session, b.id, "worker", ["src-other/"], "Other code")).toEqual({ assigned: b.id, overlaps: [] });
    expect(store.assign(a.session, c.id, "reviewer", ["src/index.ts"], "Check imports")).toEqual({ assigned: c.id, overlaps: [] });
    const [review] = await peer.inbox(c.session);
    expect(review.text).toContain("Read-only review");
    expect(review.text).toContain("Check imports");
    peer.update(c.session, "Reviewing");
    expect(store.status().units[2]).toMatchObject({ role: "reviewer", task: "Check imports", files: ["src/index.ts"], status: "Reviewing" });
    for (const bad of ["../up", ".", "src/../../up", "/etc", "C:\\temp", "**/*.ts"]) {
      expect(() => store.assign(a.session, b.id, "worker", [bad], "Bad path")).toThrow("relative");
    }
    expect(() => store.assign(a.session, b.id, "driver", [], "Test")).toThrow("worker or reviewer");
    store.handoff(a.session, c.id, "Switch");
    store.setGoal("Rebuild the cache");
    expect(peer.status().units.map(u => u.role)).toEqual(["unassigned", "unassigned", "unassigned"]);
    expect(peer.status().handoff).toBeNull();
  });

  test("a rejected reassignment preserves progress and the original task until the driver clears the conflict", async () => {
    const driver = store.join("codex", "driver", "Update the parser");
    const worker = peer.join("claude");
    store.claim(driver.session);
    store.assign(driver.session, driver.id, "worker", ["src/parser.ts"], "Implement parser");
    store.assign(driver.session, worker.id, "worker", ["tests"], "Test parser");
    await peer.inbox(worker.session);
    peer.update(worker.session, "Test cases ready");
    const before = peer.status();
    const assignSource = () => store.assign(driver.session, worker.id, "worker", ["src", "tests"], "Finish parser");
    expect(assignSource()).toEqual({ assigned: null, overlaps: [{ id: driver.id, files: ["src/parser.ts"] }] });
    expect(peer.status()).toEqual(before);
    expect(await peer.inbox(worker.session)).toEqual([]);
    store.assign(driver.session, driver.id, "worker", ["docs"], "Document parser");
    expect(assignSource()).toEqual({ assigned: worker.id, overlaps: [] });
    const messages = await peer.inbox(worker.session);
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain("Finish parser");
  });

  test("dead sessions lose driver, handoff and inbox rights even if names are reused", async () => {
    const a = store.join("claude", "a", "Audit tests");
    const b = peer.join("codex", "b");
    store.claim(a.session);
    store.handoff(a.session, b.id, "Review");
    store.leave(b.session);
    const fresh = peer.join("codex", "b");
    expect(() => peer.accept(fresh.session)).toThrow("No pending");
    await expect(peer.inbox(b.session)).rejects.toThrow("ended");
    expect(await peer.inbox(fresh.session)).toEqual([]);
    store.leave(b.session);
    expect(store.status().units).toHaveLength(2);
    store.handoff(a.session, fresh.id, "New session");
    // Simulate an exited owner without delivering its shutdown callback.
    const db = new Database(join(dir, "team.sqlite"));
    db.run("UPDATE units SET pid = -1 WHERE session = ?", [a.session]);
    db.close();
    expect(peer.status()).toMatchObject({ driver: null, handoff: null });
    expect(() => peer.accept(fresh.session)).toThrow("No pending");
    expect(() => peer.latestMessageId(a.session)).toThrow("ended");
    peer.claim(fresh.session);
    expect(store.status().driver).toBe("b");
    expect(store.disconnectAll()).toBe(1);
    expect(peer.status()).toMatchObject({ goal: "Audit tests", driver: null, units: [] });
    const d = peer.join("codex");
    expect(d.goal).toBe("Audit tests");
    expect(peer.status().driver).toBeNull();
    peer.leave(d.session);
    expect(store.status().goal).toBe("Audit tests");
    store.join("codex", undefined, "Explicit next goal");
    expect(peer.status().goal).toBe("Explicit next goal");
  });

  test("full inbox rolls back broadcasts and assignments, reads use bounded batches", async () => {
    const a = store.join("codex", "a", "Build");
    const b = peer.join("codex", "b");
    const c = peer.join("codex", "c");
    store.claim(a.session);
    for (let i = 1; i <= 100; i++) store.send(a.session, c.id, String(i));
    expect(() => store.send(a.session, "all", "batch")).toThrow("inbox is full");
    expect(() => store.assign(a.session, c.id, "worker", ["file"], "oops")).toThrow("inbox is full");
    expect(() => store.handoff(a.session, c.id, "switch")).toThrow("inbox is full");
    expect(store.status().handoff).toBeNull();
    expect(store.status().units[2].role).toBe("unassigned");
    expect(await peer.inbox(b.session)).toEqual([]);
    expect((await peer.inbox(c.session)).map(m => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
    expect(store.status().units[2].unread).toBe(80);
  });

  test("cancellation during drain leaves the message available to another reader", async () => {
    const a = store.join("codex");
    const b = peer.join("codex");
    store.send(a.session, b.id, "keep me");
    let checks = 0;
    await expect(peer.inbox(b.session, 0, () => ++checks === 1)).rejects.toThrow("cancelled");
    expect((await peer.inbox(b.session))[0].text).toBe("keep me");
    await expect(peer.inbox(b.session, 31)).rejects.toThrow("0 and 30");
    const pending = peer.inbox(b.session, 2);
    store.send(a.session, b.id, "later");
    expect((await pending)[0].text).toBe("later");
  });
});
