import { describe, expect, test } from "bun:test";
import { renderDashboard, type DashboardTarget, type RoomView } from "../team/dashboard";
import { palette, roomSidebar, sidebarWidth } from "../team/room-sidebar";

function room(): RoomView {
  return {
    project: "/projects/demo", name: "main", dir: "/state/main", cwd: "/trees/main",
    base: "main", branch: "abg/main", commit: "a".repeat(40),
    goal: "Review a large team", driver: "client-1", sessions: [],
    units: Array.from({ length: 30 }, (_, i) => ({
      id: `client-${i + 1}`, client: "client", status: "", task: "", files: [],
      capabilities: [], role: "unassigned", unread: i === 29 ? 2 : 0, wake: "",
    })),
  };
}

describe("local dashboard", () => {
  test("only active rooms in the same checkout trigger the shared checkout notice", () => {
    const here = { ...room(), base: null, cwd: "/projects/demo/web", branch: "feature" };
    const same = { ...here, name: "review", dir: "/state/review", cwd: here.project };
    const isolated = { ...room(), name: "release", dir: "/state/release" };
    const view = { rooms: [here, same, isolated], room: 0, unit: 0, note: "", warnings: [] };
    const screen = () => Bun.stripANSI(renderDashboard(view, 120, 36));
    expect(screen()).toContain("Branch  feature");
    expect(screen()).toContain("Shared checkout · review");
    expect(screen()).not.toContain("review, release");
    same.units = [];
    expect(screen()).not.toContain("Shared checkout");
  });

  test("chat recovery appears in the activity column until a client reports progress", () => {
    const current = room();
    current.sessions = [
      { id: "client-1", pid: 11, socket: "/tmp/example", mode: "terminal", recovery: "resume" },
      { id: "client-2", pid: 12, socket: "/tmp/example", mode: "terminal", recovery: "fresh" },
      { id: "client-3", pid: 13, socket: "/tmp/example", mode: "background", recovery: "resume" },
    ];
    const view = { rooms: [current], room: 0, unit: 0, note: "", warnings: [] };
    const screen = () => Bun.stripANSI(renderDashboard(view, 120, 36));
    expect(screen()).toContain("Saved chat");
    expect(screen()).toContain("Saved chat · on demand");
    expect(screen()).toContain("Fresh chat");
    current.units[1].status = "Running checks";
    expect(screen()).toContain("Running checks");
    expect(screen()).not.toContain("Fresh chat");
  });

  test("the sidebar scrolls to the active client and only live sessions are clickable", () => {
    const active = room();
    active.sessions = active.units.map((unit, index) => ({
      id: unit.id, pid: index + 10, socket: "/tmp/example", mode: index === 1 ? "background" : "terminal",
    }));
    for (const width of [45, 80, 120, 142]) {
      const { frame, clients, backRows } = roomSidebar(active, "client-30", width, 16);
      const text = Bun.stripANSI(frame);
      expect(text).toContain("← demo");
      expect(text).toContain("/ main");
      expect(text).toContain("•2");
      expect(text).not.toContain("Ctrl+S");
      expect(text).toContain("Ctrl+G");
      expect(backRows).toEqual(new Set([2, 3, 15]));
      expect(Bun.stringWidth(text)).toBe(sidebarWidth(width) * 16);
      expect([...clients.keys()]).toEqual([7, 8, 9, 10, 11, 12, 13]);
      expect(clients.get(7)).toBe("client-24");
      expect(clients.get(13)).toBe("client-30");
    }
    const { frame, clients } = roomSidebar(active, "client-1", 96, 24);
    expect(clients.has(6)).toBe(false);
    expect(clients.get(7)).toBe("client-1");
    expect(clients.has(8)).toBe(false);
    expect(clients.get(20)).toBe("client-14");
    expect(clients.has(21)).toBe(false);
    expect(Bun.stripANSI(frame)).toContain("client-2");
    expect(roomSidebar(active, "client-1", 40, 12).frame).toBe("");
    for (const [rows, lastAgent] of [[2, 2], [6, 6], [7, 5], [8, 5], [10, 7]]) {
      const small = roomSidebar(active, "client-30", 45, rows);
      expect(small.clients.get(lastAgent)).toBe("client-30");
      expect(Bun.stringWidth(Bun.stripANSI(small.frame))).toBe(sidebarWidth(45) * rows);
    }
  });

  test("manual scrolling is bounded and keeps both Rooms shortcuts pinned", () => {
    const active = room();
    for (const cols of [45, 120]) {
      const width = sidebarWidth(cols);
      for (const [requested, expected, arrow] of [[-3, 0, "↓"], [3, 3, "↕"], [90, 23, "↑"]] as const) {
        const { frame, offset } = roomSidebar(active, "client-1", cols, 16, requested);
        const text = Bun.stripANSI(frame);
        const line = (row: number) => text.slice((row - 1) * width, row * width);
        const detail = cols === 45 ? arrow : `${expected + 1}–${expected + 7}/30`;
        expect(offset).toBe(expected);
        expect(line(2)).toContain("← demo");
        expect(line(3)).toContain("/ main");
        expect(line(4).trim()).toBe("");
        expect(line(5)).toBe(" Agents" + detail.padStart(width - 8) + " ");
        expect(line(6)).toBe(" " + "▅".repeat(width - 2) + " ");
        expect(line(7)).toContain("client-" + (expected + 1));
        expect(line(14)).toBe(" " + "─".repeat(width - 2) + " ");
        expect(line(15)).toBe(" Rooms" + "Ctrl+G".padStart(width - 7) + " ");
        expect(line(16)).toBe("▀".repeat(width));
      }
    }
  });

  test("the darker roster fills unused space and the footer uses the dashboard accent", () => {
    const active = room();
    active.units = active.units.slice(0, 2);
    for (const cols of [45, 142]) {
      const { frame } = roomSidebar(active, "client-1", cols, 16);
      const row = (n: number) => frame.split(`\x1b[${n};1H`)[1].split(`\x1b[${n+1};1H`)[0];
      expect(row(5)).toContain(`38;2;${palette.accent};48;2;${palette.pane}mAgents`);
      expect(row(6)).toContain(`38;2;${palette.bg};48;2;${palette.pane}m▅`);
      expect(row(7)).toContain("48;2;" + palette.focus);
      expect(row(8)).toContain("48;2;" + palette.bg);
      expect(row(13)).toContain("48;2;" + palette.bg);
      expect(row(14)).toContain(`38;2;${palette.rule};48;2;${palette.pane}m─`);
      expect(row(15)).toContain(`38;2;${palette.accent};48;2;${palette.pane}mRooms`);
      expect(row(15)).toContain(`38;2;${palette.muted};48;2;${palette.pane}mCtrl+G`);
      expect(row(16)).toContain(`38;2;${palette.pane};48;2;${palette.bg}m▀`);
    }
  });

  test("Create, Detach and Close stay visible and clickable at every supported dashboard width", () => {
    const view = { rooms: [room()], room: 0, unit: 0, note: "", warnings: [] };
    const footer = (width: number) => Bun.stripANSI(renderDashboard(view, width, 24)).slice(-2 * width, -width);
    view.rooms[0].sessions.push({ id: "client-1", pid: 10, socket: "/tmp/example", mode: "terminal" });
    expect(footer(120)).toContain("L Label agent");
    expect(footer(120)).toContain("R Rename room");
    const stopped = { ...room(), units: [] };
    for (const rooms of [view.rooms, [stopped], []]) {
      for (let width = 45; width <= 165; width++) {
        const targets: DashboardTarget[] = [];
        const text = Bun.stripANSI(renderDashboard({ ...view, rooms }, width, 12, targets));
        expect(Bun.stringWidth(text)).toBe(width * 12);
        const bar = text.slice(-width);
        expect(bar).toContain("N New");
        expect(bar).not.toContain("Ctrl+Q");
        for (const [key, label] of [["c", "C Close…"], ["q", "Q Detach"]]) {
          const hit = targets.find(t => "key" in t && t.key === key)!;
          expect(hit.y).toBe(12);
          expect(bar.slice(hit.x - 1, hit.x - 1 + hit.width)).toBe(label);
        }
      }
    }
  });

  test("prompt and action rows have balanced padding and clickable labels at the displayed positions", () => {
    const view = { rooms: [room()], room: 0, unit: 0, note: "", warnings: [], prompt: { label: "New room name", value: "navigation" } };
    const targets: DashboardTarget[] = [];
    for (const [width, height] of [[45, 12], [80, 18], [120, 24], [142, 36]]) {
      const frame = renderDashboard(view, width, height, targets);
      expect(frame).toContain(`38;2;${palette.accent};48;2;${palette.bg}m` + " ".repeat(width >= 85 ? 3 : 2) + "New room name › ");
      expect(frame).toContain(`38;2;255;255;255;48;2;${palette.bg}mnavigation`);
      expect(frame).toContain(`38;2;${palette.accent};48;2;${palette.bg}m▌`);
      const text = Bun.stripANSI(frame);
      const line = (y: number) => text.slice((y - 1) * width, y * width);
      const actionY = height >= 18 ? height - 1 : height;
      const promptY = height >= 18 ? actionY - 3 : actionY - 1;
      expect(line(promptY).trim()).toBe("New room name › navigation▌");
      expect(line(promptY).indexOf("New")).toBe(line(actionY).indexOf("Enter"));
      if (height >= 18) {
        expect(line(promptY - 1).trim()).toBe("");
        expect(line(promptY + 1).trim()).toBe("");
        expect(line(actionY - 1)).toBe("▄".repeat(width));
        expect(line(actionY + 1)).toBe("▀".repeat(width));
      }
      expect(targets.map(hit => [hit.y, line(hit.y).slice(hit.x - 1, hit.x - 1 + hit.width)]))
        .toEqual([[actionY, "Enter Confirm"], [actionY, "Esc Cancel"]]);
    }
  });

  test("the close menu counts projects by path and keeps Delete separate on small screens", () => {
    const main = room();
    main.sessions = [{ id: "client-1", pid: 10, socket: "/tmp/example", mode: "terminal" }];
    const rooms = [main, { ...main, name: "review", dir: "/state/review" },
      { ...main, project: "/other/demo", dir: "/state/other" }];
    const view = { rooms, room: 0, unit: 0, note: "", warnings: [] };
    const targets: DashboardTarget[] = [];
    for (const [width, height] of [[45, 12], [85, 18], [150, 40]]) {
      for (const [index, action] of (["room", "project", "all"] as const).entries()) {
        const confirmation = { room: main, rooms, action };
        const text = Bun.stripANSI(renderDashboard({ ...view, confirmation }, width, height, targets));
        expect(text).toContain("2 projects · 3 rooms");
        expect(text).toContain("Stop " + (index + 1) + " managed agent");
        expect(text).toContain("Hide " + (index + 1) + " room");
        expect(text).not.toContain("Forget");
        const choices = targets.filter(t => "scope" in t);
        expect(choices.map(t => t.scope)).toEqual(["room", "project", "all"]);
        expect(choices.every(t => t.y > 0 && t.y < height && t.x + t.width - 1 <= width)).toBeTrue();
      }
      const confirmation = { room: main, rooms, action: "forget" as const };
      const text = Bun.stripANSI(renderDashboard({ ...view, confirmation }, width, height, targets));
      expect(text).toContain("Forget room?");
      expect(targets.some(hit => "scope" in hit)).toBeFalse();
    }
  });

  test("dashboard click targets follow scrolled room groups, clients and responsive actions", () => {
    const rooms = Array.from({ length: 34 }, (_, n) =>
      ({ ...room(), name: "room-" + n, project: "/projects/demo-" + Math.floor(n / 4) }));
    const view = { rooms, room: 31, unit: 28, note: "", warnings: [] };
    const targets: DashboardTarget[] = [];
    for (const width of [45, 50, 56, 70, 84, 85, 95, 103, 105, 118, 142]) {
      const text = Bun.stripANSI(renderDashboard(view, width, 24, targets));
      expect(Bun.stringWidth(text)).toBe(width * 24);
      const label = (hit: DashboardTarget) => {
        const index = (hit.y - 1) * width + hit.x - 1;
        return text.slice(index, index + hit.width);
      };
      expect(targets.some(hit => "room" in hit)).toBe(width >= 85);
      expect(targets.some(hit => "close" in hit && hit.close === "project")).toBe(width >= 85);
      expect(targets.some(hit => "close" in hit && hit.close === "room" && hit.index === view.room)).toBe(width >= 85);
      expect(targets.some(hit => "unit" in hit && hit.unit === view.unit)).toBeTrue();
      for (const hit of targets) {
        if ("close" in hit) expect(label(hit).trim()).toBe("×");
        if ("room" in hit) expect(label(hit)).toContain(rooms[hit.room].name);
        if ("unit" in hit) expect(label(hit)).toContain("client-" + (hit.unit + 1));
        if ("key" in hit && hit.key === "n") expect(label(hit)).toMatch(/^N +New/);
      }
    }
    renderDashboard({ ...view, help: true }, 120, 24, targets);
    expect(targets.map(hit => "key" in hit && hit.key)).toEqual(["?"]);
  });

  test("the dashboard uses available space for the objective and moves shortcuts into help", () => {
    const selected = room();
    selected.units = selected.units.slice(0, 2);
    selected.goal = "A long objective with multiple sentences. ".repeat(4) + "Reconciliation.";
    const view = { rooms: [selected], room: 0, unit: 0, note: "", warnings: [] };
    const screen = Bun.stripANSI(renderDashboard(view, 120, 36));
    expect(screen).toContain("Reconciliation.");
    expect(screen).not.toContain("Ctrl+S");
    for (const width of [45, 120]) {
      const help = Bun.stripANSI(renderDashboard({ ...view, help: true }, width, 24));
      expect(help).toContain("Ctrl+S");
      expect(help).toContain("Ctrl+A");
      expect(help).not.toContain("F6");
      expect(help).toContain("Ctrl+G");
      expect(help).toContain("Ctrl+Q");
      expect(help).toContain("Close… Room, Project or All");
      expect(help).toContain("Detach");
      expect(help).not.toContain("Shift+C");
      expect(help).not.toContain("Stop room and exit");
      expect(help).toContain("Delete");
      expect(help).toContain("Forget room permanently");
      expect(help).not.toContain("F8");
      expect(Bun.stringWidth(help)).toBe(width * 24);
    }
  });

  test("the selected client and inbox prompt stay visible in a long roster", () => {
    const view = { rooms: [room()], room: 0, unit: 29, note: "", warnings: [] };
    const screen = Bun.stripANSI(renderDashboard(view, 100, 25));
    expect(screen).toContain("demo / main");
    expect(screen).toContain("› client-30");
    expect(screen).toContain("Check inbox");
    expect(screen).toContain("2 unread");
    expect(screen).not.toContain("client-10");
    expect(Bun.stripANSI(renderDashboard(view, 45, 12))).toContain("› client-30");
    expect(Bun.stripANSI(renderDashboard(view, 30, 8))).toContain("Enlarge");
  });

  test("delivery warnings stand out next to counts and replace the selected agent's inbox hint", () => {
    const current = room();
    const unit = current.units[29];
    unit.wake = "stalled: 100 unread after 3 reminders";
    unit.status = "Reading";
    unit.unread = 100;
    const view = { rooms: [current], room: 0, unit: 29, note: "", warnings: [] };
    for (const [width, height] of [[45, 12], [80, 18], [120, 25]]) {
      const frame = renderDashboard(view, width, height);
      const text = Bun.stripANSI(frame);
      expect(Bun.stringWidth(text)).toBe(width * height);
      expect(text).toContain("Reading");
      expect(text).toContain("•100 !");
      expect(text).toContain("! " + unit.wake);
      expect(text.match(/100 unread/g)).toHaveLength(1);
      expect(text).not.toContain("Check inbox");
      expect(frame).toContain(`38;2;${palette.accent};48;2;${palette.focus}m•100 !`);
      const sidebar = roomSidebar(current, unit.id, width, height).frame;
      expect(Bun.stringWidth(Bun.stripANSI(sidebar))).toBe(sidebarWidth(width) * height);
      expect(Bun.stripANSI(sidebar)).toMatch(/30 +•100 !/);
    }
    unit.unread = 0;
    unit.wake = "paused: 8 reminders in 10 min";
    expect(Bun.stripANSI(renderDashboard(view, 100, 25))).toContain("! " + unit.wake);
    expect(Bun.stripANSI(roomSidebar(current, unit.id, 100, 25).frame)).toContain("!");
    // A long reason wraps in a narrow pane with room, so the cause stays readable.
    unit.wake = "waiting 12m: 3 unread, busy, a draft or an unknown prompt";
    expect(Bun.stripANSI(renderDashboard(view, 60, 25))).toMatch(/or an unknown\s+prompt/);
    expect(Bun.stripANSI(renderDashboard(view, 100, 25))).toContain("! " + unit.wake);
    unit.wake = "";
    expect(Bun.stripANSI(renderDashboard(view, 100, 25))).not.toContain("paused:");
  });

  test("statuses, goals and incoming filenames cannot inject terminal commands", () => {
    const current = room();
    current.units[0].status = "done\x1b[2J";
    current.units[0].wake = "Paused\x1b]52;c;XYZ\x07\n\u202e";
    current.goal = "objective\x1b]52;c;XYZ\x07";
    const view = { rooms: [current], room: 0, unit: 0, note: "", warnings: ["\x1b[31mfile"] };
    const raw = renderDashboard(view, 100, 30);
    expect(raw).not.toContain("\x1b]52;");
    expect(raw).not.toContain("\x07");
    expect(raw).not.toContain("\x1b[2J");
    expect(raw).not.toContain("\x1b[31m");
    expect(raw).not.toContain("\u202e");
    expect(raw).not.toContain("\n");
    expect(Bun.stripANSI(raw)).toContain("! Paused");
    expect(Bun.stripANSI(raw)).toContain("Driver");
  });
});
