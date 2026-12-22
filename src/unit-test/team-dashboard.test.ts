import { homedir } from "node:os";
import { describe, expect, test } from "bun:test";
import { renderDashboard, type DashboardTarget, type RoomView } from "../team/dashboard";
import { choices, closeRequest, renderCloseMenu } from "../team/close-menu";
import { palette, roomSidebar, shortPath, sidebarWidth } from "../team/room-sidebar";

function room(): RoomView {
  return {
    project: "/projects/demo", name: "main", dir: "/state/main", cwd: "/trees/main",
    base: "main", branch: "abg/main", commit: "a".repeat(40),
    goal: "Review a large team", driver: "client-1", sessions: [],
    units: Array.from({ length: 30 }, (_, i) => ({
      id: `client-${i + 1}`, client: "client", status: "", task: "", files: [],
      capabilities: [], listed: "never", role: "unassigned", unread: i === 29 ? 2 : 0, wake: "",
      state: "", stateAt: 0, access: "",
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
    expect(screen()).toContain("Directory  /projects/demo/web   Branch  feature ");
    expect(screen()).toContain("Shares its files with review ");
    expect(screen()).not.toContain("review, release");
    same.units = [];
    expect(screen()).not.toContain("Shares its files");
  });

  test("a project is a heading, and its rooms are indented below it", () => {
    const at = (project: string, name: string) => ({ ...room(), project, name, dir: "/state/" + project + name, cwd: project, units: room().units.slice(0, 2) });
    const rooms = [at("/work/web", "main"), at("/work/web", "review"), at("/work/docs", "main")];
    const view = { rooms, room: 1, unit: 0, note: "", warnings: [] };
    const rail = (height: number, width = 222) => {
      const text = Bun.stripANSI(renderDashboard(view, width, height));
      const size = Math.min(32, Math.floor(width * 0.21));
      return Array.from({ length: height }, (_, y) => text.slice(y * width, y * width + size).replace(" × ", "").trimEnd()).filter(line => /\w/.test(line));
    };
    const list = ["   AgentBridge", "   web/", "     ○ main", "       2 idle", "▌    ○ review", "▌      2 idle", "   docs/", "     ○ main", "       2 idle"];
    expect(rail(40).slice(0, list.length)).toEqual(list);
    // The words about each room go when space runs out. The headings stay.
    expect(rail(13, 120).filter(line => line.includes("idle"))).toEqual([]);
    expect(rail(13, 120)).toContain("   docs/");
    // A long name keeps the slash that says directory, and its close button.
    rooms[2] = at("/work/" + "long-name-".repeat(6), "main");
    expect(rail(40).some(line => /^   long-name-.*…\/$/.test(line))).toBe(true);
  });

  test("the text in the list of rooms has space around it, and a selection moves nothing", () => {
    const at = (project: string, name: string) => ({ ...room(), project, name, dir: "/state/" + project + name, cwd: project, units: room().units.slice(0, 2) });
    const rooms = [at("/work/web", "main"), at("/work/web", "review"), at("/work/docs", "main")];
    const { pane, focus } = palette;
    const name = (color: string) => ({ [pane]: "-", [focus]: "F" })[color];
    // The background of each row in the list, and what a click there selects.
    const list = (selected: number, height: number) => {
      const targets: DashboardTarget[] = [];
      const rows = renderDashboard({ rooms, room: selected, unit: 0, note: "", warnings: [] }, 222, height, targets).split(/\x1b\[\d+;1H/).slice(1);
      return rows.map((row, y) => ({
        // Two letters for a row whose lower part belongs to the next entry.
        color: name(/48;2;(\d+;\d+;\d+)/.exec(row)![1])! + (/[▂▆]{2}/.test(row) ? name(/38;2;(\d+;\d+;\d+)/.exec(row)![1]) : ""),
        text: Bun.stripANSI(row).slice(0, 32).replace(/[▌▂▆×]/g, "").trim(),
        room: targets.flatMap(hit => "room" in hit && hit.y === y + 1 ? [hit.room] : [])[0],
        close: targets.flatMap(hit => "close" in hit && hit.y === y + 1 && hit.x < 32 ? [hit.x + hit.width - 1] : [])[0],
      }));
    };
    const [first, second, third] = [0, 1, 2].map(selected => list(selected, 40).slice(2, 16));
    expect(first.map(row => row.color).join(" ")).toBe("- - -F F F F- - - - - - - - -");
    expect(second.map(row => row.color).join(" ")).toBe("- - - - - -F F F F- - - - - -");
    expect(third.map(row => row.color).join(" ")).toBe("- - - - - - - - - - -F F F F-");
    const rule = "─".repeat(26);
    for (const rows of [first, second, third]) {
      // The edge of a highlight takes the place of the line below it.
      const line = rows === second ? "" : rule;
      expect(rows.map(row => row.text)).toEqual([rule, "web/", "", "○ main", "2 idle", "", "○ review", "2 idle", line, "docs/", "", "○ main", "2 idle", ""]);
      // As far from the right edge as the text is from the left one.
      expect(new Set(rows.flatMap(row => row.close ?? []))).toEqual(new Set([30]));
    }
    // The whole highlight belongs to its room.
    expect([first, second, third].map((rows, i) => rows.every(row => !row.color.includes("F") || row.room === i))).toEqual([true, true, true]);
    // Without the space for all of it, no room is pushed out of the window.
    for (let height = 12; height <= 40; height++) for (const selected of [0, 2]) {
      const names = list(selected, height).map(row => row.text).filter(text => /^○/.test(text));
      expect(names.map(text => text.split(" ")[1])).toEqual(["main", "review", "main"]);
    }
  });

  test("the working directory of a room stays readable at every size", () => {
    const home = homedir();
    expect(shortPath(home + "/work/clients/acme/src/web")).toBe("~/work/clients/acme/src/web");
    expect(shortPath(home + "/work/clients/acme/src/web", 20)).toBe("…/acme/src/web");
    // Two checkouts of one project often differ only in the folder above.
    expect(shortPath("/work/company-platform-production/web", 28)).toBe("…any-platform-production/web");
    expect(shortPath("/work/company-platform-staging/web", 28)).toBe("…ompany-platform-staging/web");
    expect(shortPath("/srv", 4)).toBe("/srv");
    for (const path of ["/", "/srv", "/a/very-long-folder-name", home + "/プロジェクト/とても長いフォルダー名/ウェブ", "/x/👩‍👩‍👧👩‍👩‍👧/web"]) {
      for (let width = 1; width < 40; width++) expect(Bun.stringWidth(shortPath(path, width))).toBeLessThanOrEqual(width);
    }
    expect(shortPath("/tmp/\x1b[31mred")).not.toContain("\x1b");
    const tree = { ...room(), cwd: home + "/work/trees/main", units: room().units.slice(0, 2) };
    const show = (width: number, height: number) => Bun.stripANSI(renderDashboard({ rooms: [tree], room: 0, unit: 0, note: "", warnings: [] }, width, height));
    for (const [width, height] of [[222, 67], [140, 36], [84, 24]]) {
      expect(show(width, height)).toContain("Directory  ~/work/trees/main ");
      expect(show(width, height)).toMatch(/Branch +abg\/main, worktree from main aaaaaaaa/);
    }
    for (const [width, height] of [[60, 20], [45, 12]]) expect(show(width, height)).toContain("/trees/main, branch abg/main");
  });

  test("two projects with one name stay distinct in the header and the question", () => {
    const long = "/work/" + "a".repeat(75);
    for (const [one, two] of [["/work/company-platform-production/web", "/work/company-platform-staging/web"], [long + "-prod/web", long + "-test/web"]]) {
      const rooms = [one, two].map(project => ({ ...room(), project, cwd: project, dir: "/state" + project, base: null, units: room().units.slice(0, 2) }));
      const tail = (path: string) => path.slice(-12);
      for (const [width, height] of [[222, 67], [308, 41], [120, 30]]) {
        for (const [index, path] of [one, two].entries()) {
          expect(Bun.stripANSI(renderDashboard({ rooms, room: index, unit: 0, note: "", warnings: [] }, width, height))).toContain(tail(path));
        }
      }
      const ask = (index: number) => Bun.stripANSI(renderCloseMenu(closeRequest("project", rooms[index], undefined, rooms)!, 120, 30, []));
      expect(ask(0)).toContain(tail(one));
      expect(ask(1)).toContain(tail(two));
    }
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
    expect(screen()).toContain("Saved chat, works on demand");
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
      // Two agents have room for a line about each and a blank one between.
      for (const y of [7, 8]) expect(row(y)).toContain("48;2;" + palette.focus);
      for (const y of [9, 10]) {
        expect(row(y)).toContain("48;2;" + palette.bg);
        expect(row(y)).not.toContain("48;2;" + palette.focus);
      }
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
    expect(footer(120)).toMatch(/^ {3}Enter Open {3}↑ ↓ Agents {3}← → Rooms {3}N New room {20,}\? Help {3}Q Detach {3}C Close… {3}$/);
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
        expect(text).toContain("2 projects, 3 rooms");
        const plural = index ? "s" : "";
        expect(text).toContain(["Close room main?", "Close project demo?", "Close all rooms?"][index]);
        expect(text).toContain(`Stops ${index + 1} agent${plural} and hides ${index + 1} room${plural}.`);
        expect(text).not.toContain("Forget");
        const choices = targets.filter(t => "scope" in t);
        expect(choices.map(t => t.scope)).toEqual(["room", "project", "all"]);
        expect(choices.every(t => t.y > 0 && t.y < height && t.x + t.width - 1 <= width)).toBeTrue();
      }
      const confirmation = { room: main, rooms, action: "forget" as const };
      const text = Bun.stripANSI(renderDashboard({ ...view, confirmation }, width, height, targets));
      expect(text).toContain("Forget room main?");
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
      expect(help).toContain(width < 85 ? "Close… Agent, Room, Project or All" : "Close agents or rooms");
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
    expect(screen).toMatch(/▌○ client-30 .* •2 /);
    expect(screen).toContain("Ask it to check its inbox");
    expect(screen).toContain("2 unread");
    expect(screen).not.toContain("client-10");
    expect(Bun.stripANSI(renderDashboard(view, 45, 12))).toContain("▌○ client-30");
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
      expect(frame).toContain(`38;2;${palette.red};48;2;${palette.focus}m •100 !`);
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

  const at = (text: string, width: number, y: number) => text.slice((y - 1) * width, y * width);

  /** Three agents: the driver at work, a reviewer with a question, an idle one. */
  function team(): RoomView {
    const current = { ...room(), goal: "Make retries safe", driver: "claude" };
    current.units = ["claude", "codex", "agy"].map((id, i) => ({ ...current.units[i], id, client: id, status: "Update from " + id }));
    Object.assign(current.units[0], { state: "working", stateAt: Date.now() - 180_000 });
    Object.assign(current.units[1], { state: "asking", stateAt: Date.now() - 120_000, role: "reviewer", task: "Review the retry path" });
    current.units[2].state = "idle";
    current.sessions = current.units.map((unit, i) => ({ id: unit.id, pid: i + 1, socket: `/tmp/abg-${unit.id}/pty`, mode: "terminal" as const }));
    return current;
  }

  test("a wide window shows the selected agent and its terminal next to the list, and all actions are where they appear", () => {
    const lines = ["\x1b]52;c;XYZ\x07one", "", "─".repeat(300), "two\x1b[2J", "● " + "word ".repeat(60) + "last-word"];
    const view = { rooms: [team()], room: 0, unit: 0, note: "", warnings: [], screen: { socket: "/tmp/abg-claude/pty", lines } };
    const targets: DashboardTarget[] = [];
    for (const [width, height] of [[160, 24], [222, 67], [308, 41]]) {
      const raw = renderDashboard(view, width, height, targets);
      const text = Bun.stripANSI(raw);
      expect(Bun.stringWidth(text)).toBe(width * height);
      expect(raw).not.toContain("\x1b]52;");
      expect(raw).not.toContain("\x1b[2J");
      // Long rules shrink to the panel instead of filling it line by line.
      expect(text.match(/─{33,}/g)).toHaveLength(1);
      expect(text).toContain("1 needs you, 1 working, 1 idle");
      expect(text).toMatch(/ {4}(word )*last-word/);
      const labels = { r: "R Rename", g: "G Change objective", "+": "+ Add agent", l: "L Label", p: "P Permissions", x: "X Stop", q: "Q Detach" };
      for (const [key, label] of Object.entries(labels)) {
        const hits = targets.filter(t => "key" in t && t.key === key);
        expect(hits.map(hit => at(text, width, hit.y).slice(hit.x - 1, hit.x - 1 + hit.width))).toEqual([label]);
      }
      // The driver cannot be made driver again. Its view opens like Enter.
      expect(targets.some(t => "key" in t && t.key === "d")).toBeFalse();
      const panes = targets.filter(t => "key" in t && t.key === "\r" && t.y < height - 1);
      expect(at(text, width, panes[0].y)).toContain("Terminal");
      expect(panes.every(hit => hit.x > width / 3 && hit.x + hit.width - 1 <= width)).toBeTrue();
    }
    // Another agent's screen never appears under this name, also when an agent
    // with the same ID takes its place while help is open.
    expect(Bun.stripANSI(renderDashboard({ ...view, unit: 2 }, 222, 67))).not.toContain("last-word");
    const other = team();
    other.sessions[0].socket = "/tmp/abg-other/pty";
    expect(Bun.stripANSI(renderDashboard({ ...view, help: true }, 222, 67))).toContain("last-word");
    expect(Bun.stripANSI(renderDashboard({ ...view, rooms: [other], help: true }, 222, 67))).not.toContain("last-word");
  });

  test("whatever takes a click is drawn there, at every size and in every state", () => {
    const labels: Record<string, string> = { r: "R Rename", l: "L Label", p: "P Permissions", d: "D Make driver", x: "X ",
      "+": "+ Add agent", n: "N New", q: "Q Detach", c: "C Close", "?": "?" };
    const stopped = team();
    stopped.units = [];
    stopped.stopped = ["claude", "codex", "agy"].map(id => ({ ...team().units[0], id, client: id, status: "",
      stopped: { id, command: id, mode: "terminal" as const } }));
    const peer = { ...team(), name: "review", dir: "/state/review" };
    const long = team();
    long.units[1].wake = "stalled: 3 unread after 3 reminders";
    long.units[1].capabilities = ["one", "two", "three", "four"];
    const warnings = ["Room review works on the same files: src/a.ts", "codex there: Review"];
    for (const current of [team(), stopped, long, room()]) for (const unit of [0, 1]) {
      for (const extra of [{}, { note: "Something happened." }, { prompt: { label: "New room name", value: "x" } }]) {
        const view = { rooms: [current, peer], room: 0, unit, note: "", warnings, ...extra };
        for (const width of [45, 60, 84, 85, 120, 159, 160, 222]) for (const height of [12, 13, 17, 18, 24, 30, 45]) {
          const targets: DashboardTarget[] = [];
          const text = Bun.stripANSI(renderDashboard(view, width, height, targets));
          expect(text.length).toBe(width * height);
          for (const hit of targets) {
            const drawn = at(text, width, hit.y).slice(hit.x - 1, hit.x - 1 + hit.width);
            expect(drawn).toHaveLength(hit.width);
            if ("key" in hit && labels[hit.key]) expect(drawn).toStartWith(labels[hit.key]);
            if ("close" in hit) expect(drawn).toBe(" × ");
            // No two targets may claim one place.
            expect(targets.filter(t => t.y === hit.y && t.x < hit.x + hit.width && hit.x < t.x + t.width).length)
              .toBe("key" in hit && /^\x1b\[/.test(hit.key) ? 2 : 1);
          }
        }
      }
    }
  });

  test("wide and joined characters keep every row at the window's width", () => {
    const current = team();
    current.labels = new Map([["claude", "⚙️⚙️⚙️ The build coordinator for staging"], ["codex", "👩‍👩‍👧 レビュー担当のエージェント"]]);
    current.units[0].status = "日本語のステータス ".repeat(20);
    current.goal = "⚙️ 目標 ".repeat(30);
    const view = { rooms: [current], room: 0, unit: 0, note: "", warnings: ["⚙️⚙️ " + "変更 ".repeat(80)] };
    for (const [width, height] of [[45, 12], [80, 24], [140, 36], [222, 67], [308, 41]]) {
      const rows = renderDashboard(view, width, height).split(/\x1b\[\d+;1H/).slice(1);
      expect(rows.map(row => Bun.stringWidth(Bun.stripANSI(row)))).toEqual(Array(height).fill(width));
      const sidebar = roomSidebar(current, "claude", width, height).frame.split(/\x1b\[\d+;1H/).slice(1);
      expect(new Set(sidebar.map(row => Bun.stringWidth(Bun.stripANSI(row))))).toEqual(new Set([sidebarWidth(width)]));
    }
  });

  test("the terminal view takes the slack out of a layout and never out of text", () => {
    const name = "path/to/________" + "a".repeat(80);
    const lines = ["Delete " + name + "?", "x====y " + "b".repeat(90), "=".repeat(200), "│ left" + " ".repeat(180) + "right │"];
    const view = { rooms: [team()], room: 0, unit: 0, note: "", warnings: [], screen: { socket: "/tmp/abg-claude/pty", lines } };
    const text = Bun.stripANSI(renderDashboard(view, 160, 45));
    const shown = Array.from({ length: 45 }, (_, y) => at(text, 160, y + 1).slice(100).trim()).join("");
    expect(shown).toContain(name);
    expect(shown).toContain("x====y");
    expect(text.match(/={8,}/g)).toHaveLength(1);
    expect(text).toMatch(/│ left +right │/);
  });

  test("the quiet counts give way to the action beside them", () => {
    const current = team();
    const more = ["not started", "idle", "working", "asking"] as const;
    current.units.push(...more.map((state, i) => ({ ...current.units[2], id: "agy-" + (i + 2), state })));
    current.stopped = [{ ...current.units[2], id: "codex-2", stopped: { id: "codex-2", command: "codex", mode: "terminal" } }];
    const screen = (width: number) => Bun.stripANSI(renderDashboard({ rooms: [current], room: 0, unit: 0, note: "", warnings: [] }, width, 67));
    expect(screen(150)).toMatch(/Agents  2 need you, 2 working, 2 idle, 1 not started, 1 stopped +\+ Add agent/);
    for (const width of [70, 160, 222]) expect(screen(width)).toMatch(/Agents  2 need you, 2 working[^+]* \+ Add agent/);
  });

  test("unopened agents are not idle, and late mail is not a failure", () => {
    const current = team();
    for (const unit of current.units) unit.state = "not started";
    const view = { rooms: [current], room: 0, unit: 0, note: "", warnings: [] };
    const screen = () => renderDashboard(view, 222, 40);
    expect(Bun.stripANSI(screen())).toContain("3 not started");
    expect(Bun.stripANSI(screen())).not.toContain("idle");
    Object.assign(current.units[1], { state: "working", unread: 1, wake: "waiting 3m: 1 unread, turn in progress or interrupted" });
    expect(Bun.stripANSI(screen())).toContain("1 unread, waiting");
    expect(screen()).not.toContain("38;2;" + palette.red);
    current.units[1].wake = "stalled: 1 unread after 3 reminders";
    expect(Bun.stripANSI(screen())).toContain("1 unread, not delivered");
    expect(Bun.stripANSI(screen())).toContain("1 with undelivered mail");
    expect(screen()).toContain("38;2;" + palette.red);
  });

  test("only what waits for the operator is solid amber, and its question takes the space of the details", () => {
    const question = Array.from({ length: 40 }, (_, i) => "question " + i);
    const view = { rooms: [team()], room: 0, unit: 1, note: "", warnings: [], screen: { socket: "/tmp/abg-codex/pty", lines: question } };
    const amber = `48;2;${palette.amber}m`;
    for (const [width, height, note] of [[222, 67, ""], [140, 32, ""], [140, 32, "Something happened."], [100, 30, "Something happened."], [100, 29, "Something happened."]] as const) {
      view.note = note;
      const frame = renderDashboard(view, width, height);
      const text = Bun.stripANSI(frame);
      expect(text).toContain(height > 40 ? " Needs you 2m " : "Needs you");
      expect(text).toContain("Waiting for your answer");
      expect(text).toContain("Enter Answer");
      expect(text).toContain("question 39");
      expect(frame).toContain(amber);
      view.rooms[0].units[1].state = "idle";
      expect(renderDashboard(view, width, height)).not.toContain(amber);
      view.rooms[0].units[1].state = "asking";
    }
    // The tightest case: many agents, a long objective and a message at once.
    const [full] = view.rooms;
    full.goal = "A long goal that needs more than one line. ".repeat(6);
    full.units.push(...room().units.slice(0, 6));
    full.units[1].unread = 1;
    view.note = "Something happened.";
    for (const width of [68, 96, 110]) for (const height of [38, 39, 40, 41, 43, 44, 48]) {
      expect(Bun.stripANSI(renderDashboard(view, width, height))).toContain("question 39");
    }
    const { frame } = roomSidebar(view.rooms[0], "claude", 120, 30);
    expect(frame.split(amber)).toHaveLength(2);
    expect(Bun.stripANSI(frame)).toContain(" Needs you ");
  });

  test("the agent list stays in place while the selection moves", () => {
    const current = team();
    current.units[1].capabilities = ["one", "two", "three"];
    current.units[2].status = "";
    for (const [width, height] of [[80, 24], [100, 26], [120, 30], [140, 36], [222, 67]]) {
      const tops = current.units.map((_, unit) => {
        const targets: DashboardTarget[] = [];
        renderDashboard({ rooms: [current], room: 0, unit, note: "", warnings: [] }, width, height, targets);
        return targets.filter(t => "unit" in t).map(t => t.y).join();
      });
      expect(new Set(tops).size).toBe(1);
    }
  });

  test("agents that don't fit are counted, and the list comes before the details", () => {
    const view = { rooms: [room()], room: 0, unit: 14, note: "", warnings: [] };
    for (const [width, height] of [[80, 24], [130, 30], [222, 30]]) {
      const targets: DashboardTarget[] = [];
      const text = Bun.stripANSI(renderDashboard(view, width, height, targets));
      const shown = targets.filter(t => "unit" in t).map(t => t.unit);
      expect(shown).toContain(14);
      expect(text).toContain(`${shown[0] ? shown[0] + " more above, " : ""}${29 - shown.at(-1)!} more below`);
      expect(Bun.stringWidth(text)).toBe(width * height);
    }
    const six = { ...room(), units: room().units.slice(0, 6) };
    six.units[0].capabilities = ["one", "two", "three"];
    for (const note of ["", "Something happened."]) {
      const text = Bun.stripANSI(renderDashboard({ ...view, note, rooms: [six], unit: 0 }, 80, 24));
      for (const { id } of six.units) expect(text).toContain(id);
      expect(text).not.toContain(" more ");
    }
  });

  test("the standing note about full access takes one line and no question away", () => {
    const before = process.env.AGENTBRIDGE_SAFE;
    process.env.AGENTBRIDGE_SAFE = "0";
    try {
      const question = Array.from({ length: 40 }, (_, i) => "question " + i);
      const view = { rooms: [team()], room: 0, unit: 1, note: "", warnings: [], screen: { socket: "/tmp/abg-codex/pty", lines: question } };
      for (const [width, height] of [[140, 32], [222, 67], [45, 12], [80, 17]]) {
        const text = Bun.stripANSI(renderDashboard(view, width, height));
        expect(text).toHaveLength(width * height);
        const y = height - (height >= 18 ? 3 : 1);
        expect(at(text, width, y).trim()).toStartWith("AGENTBRIDGE_SAFE=0: new agents");
        if (height > 24) expect(text).toContain("question 39");
      }
    } finally {
      if (before === undefined) delete process.env.AGENTBRIDGE_SAFE;
      else process.env.AGENTBRIDGE_SAFE = before;
    }
  });

  test("a status that the list cuts is shown in full with the agent", () => {
    const current = team();
    for (const [width, repeats] of [[100, 11], [222, 16]]) {
      current.units[0].status = "Checking the parser. ".repeat(repeats) + "Tail.";
      const text = Bun.stripANSI(renderDashboard({ rooms: [current], room: 0, unit: 0, note: "", warnings: [] }, width, 60));
      expect(text).toContain("Update ");
      expect(text).toContain("Tail.");
    }
    current.units[0].status = "Short";
    expect(Bun.stripANSI(renderDashboard({ rooms: [current], room: 0, unit: 0, note: "", warnings: [] }, 222, 60)).match(/Short/g)).toHaveLength(1);
  });

  test("questions and help open over a dimmed dashboard that takes no clicks", () => {
    const current = team();
    const view = { rooms: [current], room: 0, unit: 1, note: "", warnings: [] };
    const confirmation = closeRequest("agent", current, "codex", [current])!;
    const targets: DashboardTarget[] = [];
    for (const extra of [{ confirmation }, { help: true }]) {
      const frame = renderDashboard({ ...view, ...extra }, 222, 67, targets);
      expect(Bun.stripANSI(frame)).toContain("Make retries safe");
      // The question's own chip and headline stay out of the picture.
      expect(frame).not.toContain(`48;2;${palette.amber}m`);
      expect(targets.every(t => "scope" in t || "key" in t && t.y === 66)).toBeTrue();
    }
    const menu = Bun.stripANSI(renderDashboard({ ...view, confirmation }, 222, 67, targets));
    expect(menu).toContain("Stop codex?");
    expect(targets.filter(t => "scope" in t)).toHaveLength(4);
    const small = Bun.stripANSI(renderDashboard({ ...view, confirmation }, 80, 24, targets));
    expect(small).not.toContain("Make retries safe");
    expect(Bun.stringWidth(small)).toBe(80 * 24);
    // No shortcut is cut at the narrowest width with two columns.
    expect(Bun.stripANSI(renderDashboard({ ...view, help: true }, 85, 24))).not.toMatch(/(?<!Close)…/);
  });

  test("a choice for one agent never falls on its replacement or on the room", () => {
    const session = (id: string, pid = 1) => ({ id, pid, socket: `/tmp/abg-${id}-${pid}/pty`, mode: "terminal" as const });
    const shown = { ...room(), sessions: [session("client-1"), session("client-2")] };
    const now = (...sessions: RoomView["sessions"]) => [{ ...shown, sessions }];
    const same = closeRequest("agent", shown, "client-2", now(session("client-1"), session("client-2")))!;
    expect(same.agent!.id).toBe("client-2");
    expect(choices(same)).toEqual(["agent", "room", "project", "all"]);
    // It exited, another agent took its ID, or it runs in a terminal of its own.
    expect(closeRequest("agent", shown, "client-2", now(session("client-1")))).toBeUndefined();
    expect(closeRequest("agent", shown, "client-2", now(session("client-1"), session("client-2", 2)))).toBeUndefined();
    expect(closeRequest("agent", shown, "client-3", now(session("client-1")))).toBeUndefined();
    // The menu itself opens on the room whatever happened to an agent.
    expect(closeRequest("room", shown, "client-2", now(session("client-1")))!.action).toBe("room");
    expect(closeRequest("room", shown, "client-2", [])).toBeUndefined();
  });

  test("the menu says what a stop costs, and every row with an × names a running agent", () => {
    const current = room();
    current.sessions = [{ id: "client-1", pid: 1, socket: "/tmp/abg-1/pty", mode: "terminal" }];
    Object.assign(current.units[0], { task: "Check\x1b[2J parser", unread: 3 });
    current.labels = new Map([["client-1", "Parser\x1b]52;c;XYZ\x07"]]);
    const request = closeRequest("agent", current, "client-1", [current])!;
    const menu = renderCloseMenu(request, 80, 24, []);
    expect(Bun.stripANSI(menu)).toContain("Drops its assignment, 3 unread messages and the driver role.");
    expect(menu).not.toContain("\x1b[2J");
    expect(menu).not.toContain("\x1b]52;");
    const { stops } = roomSidebar(current, "client-1", 120, 30);
    expect(new Set(stops.values())).toEqual(new Set(["client-1"]));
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
