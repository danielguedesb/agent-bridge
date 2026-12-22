import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VERSION } from "../project";

setDefaultTimeout(30_000);

const ROOT = join(import.meta.dir, "../..");
const PACKAGE = "@danielguedesb/agentbridge";
const INSTALL = ["sh", join(ROOT, "install.sh")];
const smokeRelease: string = "../../scripts/smoke-release.mjs";
const { createHome, runAs, serveReleases } = (await import(smokeRelease)) as {
  createHome(): string;
  serveReleases(state: { latest: string; releases: Record<string, string> }): { url: string; stop(): void };
  runAs(home: string, releases: string, command: string[], path?: string): Promise<{ code: number; output: string }>;
};

const work = mkdtempSync(join(tmpdir(), "abg-install-"));
const state = { latest: "", releases: {} as Record<string, string> };
const server = serveReleases(state);
const homes: string[] = [];

/** An empty home folder, with a way to run commands in it. */
function newHome() {
  const home = createHome();
  homes.push(home);
  const run = (command: string[], path?: string, releases = server.url) => runAs(home, releases, command, path);
  return { home, run, install: (path?: string, releases?: string) => run(INSTALL, path, releases), version: async () => (await run(["abg", "--version"])).output.trim() };
}

/** "wx" never writes through a link, such as the one to the real Bun. */
function executable(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { flag: "wx", mode: 0o755 });
}

function bun(args: string[], cwd: string) {
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, ...args], { cwd, stderr: "pipe" });
  if (exitCode !== 0) throw new Error(stderr.toString());
}

/** A package that only knows its version, or the real CLI. */
function pack(version: string, name = PACKAGE, real = false) {
  const folder = join(work, `${name.replace("/", "-")}-${version}`);
  const cli = join(folder, "dist/cli.js");
  if (real) bun(["build", join(ROOT, "src/cli.ts"), "--target", "bun", "--outfile", cli], ROOT);
  else {
    // While the home folder has a file "kill-fails", it ends with the code in there.
    executable(cli, `#!/usr/bin/env bun
const kill = process.argv.slice(2).join(" ") === "kill --all";
console.log(kill ? "v${version} stops everything" : "agentbridge v${version}");
const fails = process.env.HOME + "/kill-fails";
if (kill && require("fs").existsSync(fails)) process.exit(Number(require("fs").readFileSync(fails)));
`);
  }
  cpSync(join(ROOT, "install.sh"), join(folder, "install.sh"));
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version, bin: { agentbridge: "dist/cli.js", abg: "dist/cli.js" } }));
  const file = `${folder}.tgz`;
  bun(["pm", "pack", "--quiet", "--filename", file], folder);
  return { folder, file };
}

let original: ReturnType<typeof pack>;
beforeAll(() => {
  for (const version of ["1.0.0", "1.1.0"]) state.releases[version] = pack(version).file;
  original = pack("0.1.31", "@raysonmeng/agentbridge");
});
afterAll(() => {
  server.stop();
  for (const folder of [work, ...homes]) rmSync(folder, { recursive: true, force: true });
});

describe("install.sh", () => {
  test("installs into an empty home, updates later and can be removed with Bun", async () => {
    const { run, install, version } = newHome();
    state.latest = "1.0.0";
    expect(await install()).toEqual({ code: 0, output: "Installing AgentBridge 1.0.0...\nDone. Go to a project and run: abg start\n" });
    expect(await version()).toBe("agentbridge v1.0.0");

    state.latest = "1.1.0";
    expect((await install()).output).toBe("Installing AgentBridge 1.1.0...\nDone. Agents that are running keep the old version until you restart them.\n");
    expect(await version()).toBe("agentbridge v1.1.0");

    expect((await run([...INSTALL, "1.0.0"])).code).toBe(0); // Back to a release by name.
    expect(await version()).toBe("agentbridge v1.0.0");

    expect((await run(["bun", "remove", "-g", PACKAGE])).code).toBe(0);
    expect((await run(["sh", "-c", "command -v abg agentbridge"])).output).toBe("");
  });

  test("runs in every shell that people may pipe it to", async () => {
    state.latest = "1.0.0";
    const shells = ["bash", "dash", "zsh"].filter((shell) => Bun.which(shell));
    const results = await Promise.all(shells.map((shell) => newHome().run([Bun.which(shell)!, INSTALL[1]!])));
    for (const [i, { output }] of results.entries()) {
      expect({ shell: shells[i], output }).toEqual({ shell: shells[i], output: "Installing AgentBridge 1.0.0...\nDone. Go to a project and run: abg start\n" });
    }
  });

  test("updates with a Bun that keeps the package it has from the same address", async () => {
    const { home, install, version } = newHome();
    // Bun 1.4.0 to 1.4.2 do this. They report success and change nothing.
    executable(join(home, "keeps/bun"), `#!/bin/sh
if [ "$1" = add ]; then
  if grep -qxF "$3" "$HOME/added" 2>/dev/null; then exit 0; fi
  echo "$3" >> "$HOME/added"
fi
exec "${process.execPath}" "$@"
`);
    const path = `${home}/keeps:${home}/.bun/bin:/usr/bin:/bin`;
    for (const release of ["1.0.0", "1.1.0"]) {
      state.latest = release;
      expect((await install(path)).code).toBe(0);
      expect(await version()).toBe(`agentbridge v${release}`);
    }
  });

  test("takes over from a checkout that `bun link` registered, and leaves its files alone", async () => {
    const { run, install, version } = newHome();
    const { folder } = original;
    expect((await run(["sh", "-c", `cd "${folder}" && bun link`])).code).toBe(0);
    expect(await version()).toBe("agentbridge v0.1.31");
    state.latest = "1.1.0";
    expect((await install()).code).toBe(0);
    expect(await version()).toBe("agentbridge v1.1.0");
    expect(existsSync(join(folder, "dist/cli.js"))).toBe(true);
  });

  test("installs Bun first where it is missing, in a way that a new terminal finds both", async () => {
    state.latest = "1.0.0";
    const start = async (shell: string, bunInstaller: string) => {
      const { home, run } = newHome();
      writeFileSync(join(home, "bun.sh"), bunInstaller);
      executable(join(home, "web/curl"), `#!/bin/sh\ncase "$*" in *://bun.sh/install) cat "$HOME/bun.sh" ;; *) exec /usr/bin/curl "$@" ;; esac\n`);
      const path = `${home}/web:/usr/bin:/bin`;
      return { home, ...(await run(["env", `SHELL=${shell}`, ...INSTALL], path)), terminal: () => run(["sh", "-c", ". ~/.zshrc; abg --version"], path) };
    };
    // Like the real one, this edits only a profile that exists, and only if the shell finds no Bun yet.
    const works = `mkdir -p ~/.bun/bin && ln -s ~/runtime/bun ~/.bun/bin/bun
      if command -v bun >/dev/null; then exit; fi
      if [ "$SHELL" = /bin/zsh ] && [ -w ~/.zshrc ]; then
        echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
        echo 'Added "~/.bun/bin" to $PATH in "~/.zshrc"'
      fi
      echo "To get started, run:"`;

    const newMac = await start("/bin/zsh", works);
    expect(newMac.output).toBe('Installing Bun, which runs AgentBridge...\nAdded "~/.bun/bin" to $PATH in "~/.zshrc"\nInstalling AgentBridge 1.0.0...\nDone. Open a new terminal, go to a project and run: abg start\n');
    expect((await newMac.terminal()).output).toBe("agentbridge v1.0.0\n");

    const otherShell = await start("/bin/other", works);
    expect(otherShell.output).toStartWith("Installing Bun, which runs AgentBridge...\nInstalling AgentBridge 1.0.0...\nDone. Your shell doesn't find it yet.");
    expect(otherShell.output).toEndWith(`\n  export PATH="${otherShell.home}/.bun/bin:$PATH"\n`);
    expect(existsSync(join(otherShell.home, ".zshrc"))).toBe(false);

    const fails = await start("/bin/zsh", "echo 'error: unzip is required to install bun' >&2; exit 1");
    expect(fails).toMatchObject({ code: 1, output: "Installing Bun, which runs AgentBridge...\nerror: unzip is required to install bun\nCould not install Bun. See https://bun.sh/docs/installation\n" });
  });

  test("says what to do when the shell finds no abg or another one", async () => {
    state.latest = "1.1.0";
    const { home, run, install } = newHome();
    const unseen = await install(`${home}/runtime:/usr/bin:/bin`);
    expect(unseen.code).toBe(0);
    expect(unseen.output).toContain(`  export PATH="${home}/.bun/bin:$PATH"\n`);

    executable(join(home, "npm/abg"), "#!/bin/sh\necho agentbridge v0.1.31\n");
    const hidden = await install(`${home}/npm:${home}/.bun/bin:${home}/runtime:/usr/bin:/bin`);
    expect(hidden.code).toBe(0);
    expect(hidden.output).toContain(`your shell still finds another abg first: ${home}/npm/abg\n`);

    // A room puts a link to the copy that it runs in front. That one has to stay.
    mkdirSync(join(home, "room"));
    symlinkSync(join(home, "npm/abg"), join(home, "room/abg"));
    const inRoom = await run(["env", `AGENTBRIDGE_CLI=${home}/npm/abg`, ...INSTALL], `${home}/room:${home}/.bun/bin:${home}/runtime:/usr/bin:/bin`);
    expect(inRoom).toEqual({ code: 0, output: "Installing AgentBridge 1.1.0...\nDone. Agents that are running keep the old version until you restart them.\n" });

    executable(join(home, "blocked/bun"), `#!/bin/sh
if [ "$1" = add ]; then echo "error: failed to link ${PACKAGE}: EEXIST"; exit 1; fi
exec "${process.execPath}" "$@"
`);
    const blocked = await install(`${home}/blocked:${home}/.bun/bin:/usr/bin:/bin`);
    expect(blocked.code).toBe(1);
    expect(blocked.output).toContain(`EEXIST\nThere is another abg or agentbridge in ${home}/.bun/bin.\n`);
    expect(blocked.output).toMatch(/closes all rooms:\n  curl -fsSL https:.*\/uninstall\.sh \| sh\nIf it is another program, .*\n$/);
  });

  test("never replaces another program in Bun's folder", async () => {
    const { home, install } = newHome();
    state.latest = "1.1.0";
    const mine = join(home, ".bun/bin/agentbridge");
    executable(mine, "#!/bin/sh\necho mine\n");
    expect(await install()).toEqual({ code: 1, output: `${mine} is another program. Move it to another folder, then install again.\n` });
    expect(readFileSync(mine, "utf-8")).toBe("#!/bin/sh\necho mine\n");
  });

  test("fails with a reason and keeps the version that works", async () => {
    const { home, install, version } = newHome();
    state.latest = "1.0.0";
    await install();

    state.latest = "1.2.0"; // A release without its file.
    const broken = await install();
    expect(broken.code).toBe(1);
    expect(broken.output).toContain("Could not install AgentBridge 1.2.0. Check your connection and try again.");
    expect(await version()).toBe("agentbridge v1.0.0");

    for (const latest of ["", "1.2.0-beta.1", "1.2"]) {
      state.latest = latest;
      expect(await install()).toEqual({ code: 1, output: `Found no release to install at ${server.url}\n` });
    }

    const offline = await install(undefined, "http://127.0.0.1:1/releases");
    expect(offline.code).toBe(1);
    expect(offline.output).toContain("Could not reach http://127.0.0.1:1/releases. Check your connection and try again.");

    executable(join(home, "old/bun"), `#!/bin/sh\n[ "$1" = --version ] && echo 1.2.0\n[ "$1" != -e ]\n`);
    const old = await install(`${home}/old:${home}/.bun/bin:/usr/bin:/bin`);
    expect(old).toEqual({ code: 1, output: "AgentBridge needs Bun 1.3.11 or newer. You have 1.2.0. Update it with: bun upgrade\n" });

    expect(await version()).toBe("agentbridge v1.0.0");
  });
});

describe("uninstall.sh", () => {
  const UNINSTALL = ["sh", join(ROOT, "uninstall.sh")];
  const REMOVED = "Removed AgentBridge. Your projects and the data of your rooms are still there.\n";
  const REMOVED_LINK = () => `${REMOVED}So is the checkout in ${realpathSync(original.folder)}. Delete it if you don't need it.\n`;

  /**
   * A home that also has npm, with its own folder for global packages. Its PATH
   * leads to single tools and never to a folder outside: uninstall.sh cleans every
   * folder there, and next to the real npm there may be a real AgentBridge.
   */
  function withNpm() {
    const { home, run, install } = newHome();
    for (const tool of ["npm", "node", "sh", "env", "find", "grep", "readlink", "rm"]) symlinkSync(Bun.which(tool)!, join(home, "runtime", tool));
    const here = (command: string[]) => run(command, `${home}/.bun/bin:${home}/npm/bin:${home}/runtime`);
    return {
      home, run, here, install,
      uninstall: () => here(UNINSTALL),
      npm: async (folder: string) => expect((await here(["npm", "install", "-g", "--offline", "--prefix", join(home, folder), original.file])).code).toBe(0),
      link: async () => expect((await here(["sh", "-c", `cd "${original.folder}" && bun link`])).code).toBe(0),
      /** The plugin as Claude Code records it, and a `claude` that can remove it. */
      plugin: () => {
        const registry = join(home, ".claude/plugins/known_marketplaces.json");
        mkdirSync(dirname(registry), { recursive: true });
        writeFileSync(registry, '{ "agentbridge": {} }');
        return () => executable(join(home, "runtime/claude"), `#!/bin/sh\n[ "$*" = "plugin marketplace remove agentbridge" ] && echo "{}" >"${registry}"\n`);
      },
      /** Everything with our name, except in Bun's download cache. */
      left: async () => (await here(["find", home, "(", "-name", "abg", "-o", "-name", "agentbridge", ")", "-not", "-path", "*/install/cache/*"])).output,
    };
  }

  test("removes a release, the checkout that it took over from, an npm copy and the plugin", async () => {
    const { install, uninstall, npm, link, plugin, left } = withNpm();
    state.latest = "1.0.0";
    await link();
    expect((await install()).code).toBe(0);
    await npm("npm");
    plugin()();
    expect(await uninstall()).toEqual({
      code: 0,
      output: `v1.0.0 stops everything\nv0.1.31 stops everything\nv0.1.31 stops everything\n${REMOVED_LINK()}Removed the Claude Code plugin.\n`,
    });
    expect(await left()).toBe("");
    expect(existsSync(join(original.folder, "dist/cli.js"))).toBe(true);
    expect(await uninstall()).toEqual({ code: 0, output: "AgentBridge is not installed.\n" });
  });

  test("makes room for a release where npm used Bun's folder, and finds a second folder of Bun", async () => {
    const { home, run, here, install, npm, left } = withNpm();
    state.latest = "1.0.0";
    await npm(".bun");
    await install(); // Bun 1.4.4 and newer refuse this. Older ones replace the command.
    expect((await run(["env", `BUN_INSTALL=${home}/other bun`, ...INSTALL])).output).toStartWith("Installing AgentBridge 1.0.0...\nDone");
    const removed = await here(["env", `PATH=${home}/other bun/bin:${home}/runtime`, ...UNINSTALL]);
    expect(removed.output).toEndWith(REMOVED);
    expect(await left()).toBe("");
    expect(await install()).toEqual({ code: 0, output: "Installing AgentBridge 1.0.0...\nDone. Go to a project and run: abg start\n" });
  });

  test("works in every shell, also when the checkout is gone", async () => {
    for (const shell of ["bash", "dash", "zsh"].filter((name) => Bun.which(name))) {
      const { home, here, left } = withNpm();
      const checkout = join(home, "checkout");
      cpSync(original.folder, checkout, { recursive: true });
      expect((await here(["sh", "-c", `cd "${checkout}" && bun link`])).code).toBe(0);
      renameSync(checkout, join(home, "moved"));
      expect({ shell, ...(await here([Bun.which(shell)!, UNINSTALL[1]!])) }).toEqual({ shell, code: 0, output: REMOVED });
      expect(await left()).toBe("");
    }
  });

  test("never runs or removes another program with one of the names", async () => {
    const mine = '#!/bin/sh\necho "$*" >>~/calls\n';
    for (const [folder, command] of [["npm", "abg"], [".bun", "agentbridge"]] as const) {
      const { home, install, uninstall, npm, link, left } = withNpm();
      state.latest = "1.0.0";
      // In the folder of a copy, npm or Bun would delete it.
      if (folder === "npm") await npm(folder);
      else expect((await install()).code).toBe(0);
      const taken = join(home, folder, "bin", command);
      rmSync(taken);
      executable(taken, mine);
      const before = await left();
      expect(await uninstall()).toEqual({ code: 1, output: `${taken} isn't part of AgentBridge, but would be deleted with it. Move it to another folder, then run this again.\n` });
      expect(await left()).toBe(before);

      // Also when it is a link that leads nowhere right now.
      const other = join(home, "runtime", command);
      renameSync(taken, other);
      symlinkSync(join(home, "not mounted"), taken);
      expect((await uninstall()).output).toStartWith(`${taken} isn't part of AgentBridge`);
      rmSync(taken);

      // In a folder of its own, it stays.
      await link();
      const unknown = `Your shell finds ${other}, which this script doesn't know. If it is AgentBridge, remove it the way you installed it.\n`;
      const { code, output } = await uninstall();
      expect(output).toEndWith(REMOVED_LINK() + unknown);
      expect(code).toBe(0);
      expect(await uninstall()).toEqual({ code: 0, output: unknown });
      expect(await left()).toBe(`${other}\n`);
      expect(readFileSync(other, "utf-8")).toBe(mine);
      expect(existsSync(join(home, "calls"))).toBe(false);
    }
  });

  test("stops with the next step inside a room, when something still runs and when the plugin stays", async () => {
    const { home, here, uninstall, npm, plugin, left } = withNpm();
    await npm("npm");
    const before = await left();
    for (const name of ["AGENTBRIDGE_TEAM_SESSION", "AGENTBRIDGE_CLI"]) {
      const inRoom = await here(["env", `${name}=x`, ...UNINSTALL]);
      expect(inRoom).toEqual({ code: 1, output: "This closes every room, also the one you are in. Run it in a terminal outside AgentBridge.\n" });
    }

    writeFileSync(join(home, "kill-fails"), "2");
    expect(await uninstall()).toEqual({ code: 1, output: "v0.1.31 stops everything\nCould not close everything, see above. Close what is left, then run this again.\n" });
    expect(await left()).toBe(before);

    // A copy that is broken in another way must not stay forever.
    writeFileSync(join(home, "kill-fails"), "1");
    const addClaude = plugin();
    const { code, output } = await uninstall();
    expect(output).toContain("Could not check for open rooms, see above. If an agent still runs, end its process yourself.\n");
    expect(output).toContain(REMOVED);
    expect(output).toEndWith("Could not remove the Claude Code plugin. Run this yourself:\n  claude plugin marketplace remove agentbridge\n");
    expect(code).toBe(1);
    expect(await left()).toBe("");
    addClaude();
    expect(await uninstall()).toEqual({ code: 0, output: "Removed the Claude Code plugin.\n" });
  });
});

describe("abg update", () => {
  test("stays on the latest release, then installs a newer one", async () => {
    const { run, install, version } = newHome();
    state.releases[VERSION] = pack(VERSION, PACKAGE, true).file;
    state.releases["999.0.0"] = pack("999.0.0").file;
    state.latest = VERSION;
    expect((await install()).code).toBe(0);
    expect(await run(["abg", "update"])).toEqual({ code: 0, output: `AgentBridge ${VERSION} is the latest version.\n` });

    state.latest = "0.0.1";
    expect((await run(["abg", "update"])).output).toBe(`You have AgentBridge ${VERSION}. The latest release is 0.0.1.\n`);

    state.latest = "";
    const none = await run(["abg", "update"]);
    expect(none.code).toBe(1);
    expect(none.output).toContain("Could not find the latest release.");
    expect(await version()).toBe(`agentbridge v${VERSION}`);

    // It installs the release that it compared, even if GitHub names another one a moment later.
    const lookups = ["999.0.0", "0.0.1"];
    const changing = serveReleases({ get latest() { return lookups.shift() ?? ""; }, releases: state.releases });
    expect(await run(["abg", "update"], undefined, changing.url)).toEqual({
      code: 0,
      output: "Installing AgentBridge 999.0.0...\nDone. Agents that are running keep the old version until you restart them.\n",
    });
    changing.stop();
    expect(await version()).toBe("agentbridge v999.0.0");
  });

  test("explains itself", () => {
    const run = (args: string[]) => Bun.spawnSync([process.execPath, join(ROOT, "src/cli.ts"), "update", ...args], { stderr: "pipe" });
    expect(run(["--help"]).stdout.toString()).toStartWith("Usage: abg update\n");
    expect(run(["now"]).exitCode).toBe(1);
  });
});
