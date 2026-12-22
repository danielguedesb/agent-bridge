import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  else executable(cli, `#!/usr/bin/env bun\nconsole.log("agentbridge v${version}");\n`);
  cpSync(join(ROOT, "install.sh"), join(folder, "install.sh"));
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version, bin: { agentbridge: "dist/cli.js", abg: "dist/cli.js" } }));
  const file = `${folder}.tgz`;
  bun(["pm", "pack", "--quiet", "--filename", file], folder);
  return { folder, file };
}

beforeAll(() => {
  for (const version of ["1.0.0", "1.1.0"]) state.releases[version] = pack(version).file;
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
    const { folder } = pack("0.1.31", "@raysonmeng/agentbridge");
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
