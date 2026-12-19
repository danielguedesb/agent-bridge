import { Database, SQLiteError } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isProcessAlive } from "../process-lifecycle";

// Classic pairs and rooms share a registry entry. Only clients working in the
// same checkout should share an inbox. Older rooms keep their original file.
function teamFile(dir: string, classic: boolean) {
  const metadata = join(dir, "workspace.json");
  if (!classic && existsSync(metadata) && JSON.parse(readFileSync(metadata, "utf8")).separateTeam === true) {
    return join(dir, "worktree-team.sqlite");
  }
  return join(dir, "team.sqlite");
}

const MAX_PENDING = 100;
const BUSY_TIMEOUT_MS = 3000;
export const MAX_TEXT = 4000;

export function isConversationId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

export interface Unit {
  id: string;
  client: string;
  status: string;
  role: "unassigned" | "worker" | "reviewer";
  task: string;
  files: string[];
  unread: number;
  wake: string;
  capabilities: string[];
}

interface Member {
  session: string;
  id: string;
  pid: number;
}

export interface TeamMessage {
  id: number;
  sender: string;
  text: string;
  sentAt: number;
}

interface Handoff {
  from: string | null;
  to: string;
  reason: string;
  at: number;
}

interface Leadership {
  driver: string | null;
  nominee: string | null;
  proposal: string | null;
  lastChange: string | null;
}

function checkText(value: unknown, limit = MAX_TEXT): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
    const length = typeof value === "string" ? ` Received ${value.length}.` : "";
    throw new Error(`Expected 1–${limit} characters of nonblank text without null bytes.${length}`);
  }
}

function strings(value: unknown, count: number, length: number): string[] {
  if (!Array.isArray(value) || value.length > count) throw new Error(`Expected up to ${count} strings.`);
  return value.map(item => {
    checkText(item, length);
    return item.trim();
  });
}

// Worker assignments reserve declared paths within this team. Native
// filesystem permissions remain under the client's control.
function scope(value: unknown) {
  const paths = strings(value, 50, 300).map(item => {
    const path = posix.normalize(item.replaceAll("\\", "/")).replace(/\/$/, "");
    if (!path || path === "." || path === ".." || path.startsWith("../") || path.startsWith("/")
        || /^[a-z]:/i.test(path) || /[*?\p{Cc}]/u.test(path)) {
      throw new Error("Use relative file or directory paths in the project. Omit globs.");
    }
    return path;
  });
  return [...new Set(paths)];
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function allocateUnitId(client: string, taken: Set<string>) {
  const base = client.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 50) || "unit";
  let id = base;
  for (let i = 2; taken.has(id) || id === "all"; i++) id = `${base}-${i}`;
  return id;
}

/**
 * One database per pair. Session keys fence inboxes, roles and proposals
 * against display-name reuse. BEGIN IMMEDIATE serializes competing claims,
 * changes of ownership, fan-out and competing consumers across processes.
 */
export class TeamStore {
  private readonly db: Database;

  readonly classic: boolean;

  constructor(readonly dir: string, { create = true, classic = false } = {}) {
    this.classic = classic;
    const path = teamFile(dir, classic);
    if (create) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
    }
    this.db = new Database(path, { readwrite: true, create: false });
    try {
      this.db.exec(`
        PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS units (
          session TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, client TEXT NOT NULL,
          pid INTEGER NOT NULL, status TEXT NOT NULL DEFAULT '', wake TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS conversations (
          slot TEXT PRIMARY KEY, member TEXT NOT NULL, client TEXT NOT NULL, cwd TEXT NOT NULL,
          owner TEXT UNIQUE REFERENCES units(session) ON DELETE SET NULL, native_id TEXT
        );
        CREATE TABLE IF NOT EXISTS goal (singleton INTEGER PRIMARY KEY CHECK(singleton=1), text TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS leadership (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          driver TEXT REFERENCES units(session) ON DELETE SET NULL,
          nominee TEXT REFERENCES units(session) ON DELETE SET NULL,
          proposal TEXT, lastChange TEXT
        );
        CREATE TABLE IF NOT EXISTS capabilities (
          session TEXT PRIMARY KEY REFERENCES units(session) ON DELETE CASCADE,
          items TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS assignments (
          session TEXT PRIMARY KEY REFERENCES units(session) ON DELETE CASCADE,
          role TEXT NOT NULL, task TEXT NOT NULL, files TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL REFERENCES units(session) ON DELETE CASCADE,
          sender TEXT NOT NULL, text TEXT NOT NULL, sentAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS inbox ON messages(recipient, id);
      `);
      // Old rooms can be opened by several owners at once. Serialize the
      // column check and migration so only the first opener runs ALTER.
      this.db.transaction(() => {
        this.db.run("INSERT OR IGNORE INTO leadership (singleton) VALUES (1)");
        if (!this.db.query("SELECT 1 FROM pragma_table_info('units') WHERE name = 'wake'").get()) {
          this.db.exec("ALTER TABLE units ADD COLUMN wake TEXT NOT NULL DEFAULT ''");
        }
      }).immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  static existing(dir: string, { classic = false } = {}) {
    return existsSync(teamFile(dir, classic)) ? new TeamStore(dir, { create: false, classic }) : null;
  }

  close() {
    this.db.close();
  }

  private members() {
    return this.db.query<Member, []>("SELECT session, id, pid FROM units ORDER BY rowid").all().filter(row => {
      if (isProcessAlive(row.pid)) return true;
      this.leave(row.session);
      return false;
    });
  }

  leave(session: string) {
    this.db.run("DELETE FROM units WHERE session = ?", [session]);
  }

  // Only a managed terminal binds a saved slot. Late callbacks from its
  // previous process cannot update the conversation after it leaves.
  bindConversation(session: string, slot: string, cwd: string): string | null {
    return this.db.transaction(() => {
      this.db.run(`INSERT INTO conversations (slot, member, client, cwd, owner)
        SELECT ?, id, client, ?, session FROM units WHERE session = ?
        ON CONFLICT(slot) DO UPDATE SET owner = excluded.owner
        WHERE conversations.member = excluded.member AND conversations.client = excluded.client
          AND conversations.cwd = excluded.cwd AND conversations.owner IS NULL`, [slot, cwd, session]);
      return this.db.query<{ native_id: string | null }, [string]>(
        "SELECT native_id FROM conversations WHERE owner = ?",
      ).get(session)?.native_id ?? null;
    }).immediate();
  }

  rememberConversation(session: string, client: string, id: unknown) {
    if (!isConversationId(id)) return;
    this.db.run(`UPDATE conversations SET native_id = ?
      WHERE owner = ? AND client = ? AND native_id IS NOT ?`, [id, session, client, id]);
  }

  disconnectAll() {
    // Membership and messages are session-bound. Keep the project's goal as context.
    // Some Bun versions count cascading message/role changes in run().changes.
    return this.db.query("DELETE FROM units RETURNING id").all().length;
  }

  private goal() {
    return this.db.query<{ text: string }, []>("SELECT text FROM goal").get()?.text ?? null;
  }

  private writeGoal(text: string) {
    checkText(text);
    const previous = this.goal();
    if (text === previous) return;
    this.db.run("INSERT OR REPLACE INTO goal VALUES (1, ?)", [text]);
    this.db.run("DELETE FROM assignments");
    this.db.run("UPDATE leadership SET nominee = NULL, proposal = NULL");
    this.db.run("UPDATE units SET status = ''");
    // Mail and its delivery status belong to the goal they arose under. A
    // first goal replaces none.
    if (previous === null) return;
    this.db.run("DELETE FROM messages");
    this.db.run("UPDATE units SET wake = ''");
  }

  setGoal(text: string) {
    this.db.transaction(() => this.writeGoal(text)).immediate();
  }

  restoreGoalAfterFailedStart(attempted: string, previous: string | null) {
    this.db.transaction(() => {
      if (this.members().length || this.goal() !== attempted) return;
      if (previous === null) this.db.run("DELETE FROM goal");
      else this.writeGoal(previous);
    }).immediate();
  }

  join(client: string, name?: string, goal?: string) {
    checkText(client, 128);
    return this.db.transaction(() => {
      const taken = new Set(this.members().map(row => row.id));
      const id = name ?? allocateUnitId(client, taken);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) || id === "all") {
        throw new Error("Use up to 64 letters, digits, dots, underscores or dashes. Start with a letter or digit. 'all' is reserved.");
      }
      if (taken.has(id)) throw new Error(`Unit "${id}" is already active. Omit --name to choose a free name.`);
      if (goal !== undefined) {
        if (taken.size && this.goal() && this.goal() !== goal) {
          throw new Error("This team already has a goal. Use 'abg team goal <text>' to change it for everyone.");
        }
        this.writeGoal(goal);
      }
      const session = randomUUID();
      this.db.run("INSERT INTO units (session,id,client,pid) VALUES (?, ?, ?, ?)", [session, id, client, process.pid]);
      return { id, session, goal: this.goal() };
    }).immediate();
  }

  private requireUnit(session: string) {
    const unit = this.db.query<Member, [string]>("SELECT session, id, pid FROM units WHERE session = ?").get(session);
    if (!unit || !isProcessAlive(unit.pid)) throw new Error("Team session ended. Rejoin with 'abg run <client>'.");
    return unit;
  }

  private resolve(id: unknown) {
    const member = this.members().find(row => row.id === id);
    if (!member) throw new Error("No matching teammate. Check team_status for active unit names.");
    return member;
  }

  private leadership() {
    return this.db.query<Leadership, []>("SELECT driver, nominee, proposal, lastChange FROM leadership").get()!;
  }

  private roster(): Unit[] {
    type Row = Omit<Unit, "files" | "capabilities"> & { files: string; capabilities: string };
    return this.db.query<Row, []>(`
      SELECT u.id, u.client, u.status, u.wake, coalesce(a.role, 'unassigned') AS role,
        coalesce(a.task, '') AS task, coalesce(a.files, '[]') AS files,
        coalesce(c.items, '[]') AS capabilities,
        (SELECT count(*) FROM messages WHERE recipient = u.session) AS unread
      FROM units u LEFT JOIN assignments a ON a.session = u.session
      LEFT JOIN capabilities c ON c.session = u.session ORDER BY u.rowid
    `).all().map(row => ({ ...row, files: JSON.parse(row.files), capabilities: JSON.parse(row.capabilities) }));
  }

  private overview(session?: string) {
    const members = this.members();
    const self = session === undefined ? undefined : this.requireUnit(session).id;
    const { driver, nominee, proposal, lastChange } = this.leadership();
    return {
      self, goal: this.goal(),
      driver: members.find(row => row.session === driver)?.id ?? null,
      handoff: driver && nominee && proposal ? JSON.parse(proposal) as Handoff : null,
      lastHandoff: lastChange ? JSON.parse(lastChange) as Handoff : null,
    };
  }

  status(session?: string) {
    return this.db.transaction(() => ({ ...this.overview(session), units: this.roster() })).immediate();
  }

  // Avoid loading every assignment and inbox count for a mutation response.
  acknowledgement(session: string) {
    return this.db.transaction(() => {
      const { self, goal, driver, handoff } = this.overview(session);
      return { self, goal, driver, handoff };
    }).immediate();
  }

  update(session: string, status?: unknown, capabilities?: unknown) {
    if (status === undefined && capabilities === undefined) throw new Error("Provide status or capabilities.");
    this.db.transaction(() => {
      this.requireUnit(session);
      if (status !== undefined) {
        checkText(status, 500);
        this.db.run("UPDATE units SET status = ? WHERE session = ?", [status, session]);
      }
      if (capabilities !== undefined) {
        const items = [...new Set(strings(capabilities, 20, 100))];
        this.db.run("INSERT OR REPLACE INTO capabilities VALUES (?, ?)", [session, JSON.stringify(items)]);
      }
    }).immediate();
  }

  private changeDriver(target: Member, record: Handoff | null) {
    this.db.run("UPDATE leadership SET driver = ?, nominee = NULL, proposal = NULL, lastChange = ?",
      [target.session, record ? JSON.stringify(record) : null]);
  }

  /** Operator-only override. Intentionally absent from the model's MCP tools. */
  setDriver(id: string) {
    this.db.transaction(() => {
      const target = this.resolve(id);
      const current = this.leadership().driver;
      const from = current ? this.requireUnit(current).id : null;
      this.changeDriver(target, { from, to: id, reason: "Operator override", at: Date.now() });
    }).immediate();
  }

  claim(session: string, goal?: unknown) {
    this.db.transaction(() => {
      this.members();
      const self = this.requireUnit(session);
      const { driver } = this.leadership();
      if (driver && driver !== session) throw new Error("A driver is already active. Arrange a handoff.");
      if (goal !== undefined) {
        checkText(goal);
        if (this.goal() && this.goal() !== goal) throw new Error("A different goal is on record. Ask the operator to change it.");
        this.writeGoal(goal);
      }
      if (!this.goal()) throw new Error("Provide the user's objective as goal when claiming the first task.");
      if (!driver) this.changeDriver(self, null);
    }).immediate();
  }

  private requireDriver(session: string) {
    const self = this.requireUnit(session);
    if (this.leadership().driver !== session) throw new Error("Only the current driver can do that.");
    return self;
  }

  handoff(session: string, to: unknown, reason: unknown) {
    checkText(reason, 500);
    this.db.transaction(() => {
      const from = this.requireDriver(session);
      const target = this.resolve(to);
      if (target.session === session) throw new Error("Propose a different unit as driver.");
      const record: Handoff = { from: from.id, to: target.id, reason, at: Date.now() };
      this.db.run("UPDATE leadership SET nominee = ?, proposal = ?", [target.session, JSON.stringify(record)]);
      this.enqueue(from.id, target, `Driver handoff proposed. Check team_status and use team_accept if you agree. Reason — ${reason}`);
    }).immediate();
  }

  accept(session: string) {
    this.db.transaction(() => {
      this.members();
      const target = this.requireUnit(session);
      const { driver, nominee, proposal } = this.leadership();
      if (!driver || nominee !== session || !proposal) throw new Error("No pending handoff to this unit.");
      this.changeDriver(target, { ...JSON.parse(proposal), at: Date.now() });
      this.enqueue(target.id, this.requireUnit(driver), `Accepted the driver handoff. ${target.id} is now driving.`);
    }).immediate();
  }

  assign(session: string, to: unknown, role: unknown, files: unknown, task: unknown) {
    if (role !== "worker" && role !== "reviewer") throw new Error("Choose worker or reviewer.");
    const paths = scope(files);
    checkText(task);
    return this.db.transaction(() => {
      const driver = this.requireDriver(session);
      const target = this.resolve(to);
      const conflicts = role === "reviewer" ? [] : this.roster()
        .filter(row => row.id !== target.id && row.role === "worker")
        .map(row => ({ id: row.id, files: row.files.filter(f => paths.some(p => overlaps(p, f))) }))
        .filter(row => row.files.length > 0);
      if (conflicts.length) return { assigned: null, overlaps: conflicts };
      this.db.run("INSERT OR REPLACE INTO assignments VALUES (?, ?, ?, ?)", [target.session, role, task, JSON.stringify(paths)]);
      this.db.run("UPDATE units SET status = 'Assigned' WHERE session = ?", [target.session]);
      if (target.session !== session) {
        const label = role === "reviewer" ? "Read-only review" : "Work";
        this.enqueue(driver.id, target, `${label} assigned. Check team_status for the current task and file scope before acting.\n${task}`);
      }
      return { assigned: target.id, overlaps: conflicts };
    }).immediate();
  }

  private enqueue(sender: string, target: Member, text: string) {
    const count = this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM messages WHERE recipient = ?");
    if (count.get(target.session)!.n >= MAX_PENDING) {
      throw new Error(`${target.id}'s inbox is full. Nothing was sent.`);
    }
    this.db.run("INSERT INTO messages (recipient,sender,text,sentAt) VALUES (?, ?, ?, ?)", [target.session, sender, text, Date.now()]);
  }

  send(session: string, to: unknown, text: unknown) {
    checkText(text);
    return this.db.transaction(() => {
      const sender = this.requireUnit(session).id;
      const targets = this.members().filter(row => row.session !== session && (to === "all" || to === row.id));
      if (!targets.length) throw new Error("No matching teammate. Check team_status for active unit names.");
      for (const target of targets) this.enqueue(sender, target, text);
      return { queued: targets.map(row => row.id) };
    }).immediate();
  }

  // An unopened nominee must be able to accept a handoff. A general
  // announcement alone should not start every client in a room.
  hasPendingWork(session: string): boolean {
    return !!this.db.query(`SELECT 1 FROM assignments WHERE session = ?
      UNION ALL SELECT 1 FROM leadership WHERE nominee = ? AND driver IS NOT NULL`).get(session, session);
  }

  latestMessageId(session: string): number {
    this.requireUnit(session);
    return this.db.query<{ latest: number }, [string]>(
      "SELECT coalesce(max(id), 0) AS latest FROM messages WHERE recipient = ?",
    ).get(session)!.latest;
  }

  unread(session: string): { count: number; oldest: number; latest: number } {
    this.requireUnit(session);
    return this.db.query<{ count: number; oldest: number; latest: number }, [string]>(`
      SELECT count(*) AS count, coalesce(min(id), 0) AS oldest, coalesce(max(id), 0) AS latest
      FROM messages WHERE recipient = ?
    `).get(session)!;
  }

  // Don't delay PTY input behind another writer. The owner retries skipped
  // writes on its next poll. SQLite counts matching rows even if unchanged.
  setWake(session: string, wake: string): boolean {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      return this.db.query("UPDATE units SET wake = substr(?, 1, 120) WHERE session = ?")
        .run(wake, session).changes > 0;
    } catch (error) {
      if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) return false;
      throw error;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  async inbox(session: string, waitSeconds: unknown = 0, active: () => boolean = () => true) {
    if (typeof waitSeconds !== "number" || !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 30) {
      throw new Error("waitSeconds must be an integer between 0 and 30.");
    }
    const deadline = performance.now() + waitSeconds * 1000;
    while (active()) {
      if (this.latestMessageId(session)) {
        const batch = this.db.transaction(() => {
          this.requireUnit(session);
          const messages = this.db.query<TeamMessage, [string]>(
            "SELECT id, sender, text, sentAt FROM messages WHERE recipient = ? ORDER BY id LIMIT 20",
          ).all(session);
          if (!active()) throw new Error("Team request cancelled.");
          if (messages.length) {
            this.db.run("DELETE FROM messages WHERE recipient = ? AND id <= ?", [session, messages.at(-1)!.id]);
          }
          return messages;
        }).immediate();
        if (batch.length) return batch;
      }
      if (performance.now() >= deadline) return [];
      await Bun.sleep(250);
    }
    throw new Error("Team request cancelled.");
  }
}
