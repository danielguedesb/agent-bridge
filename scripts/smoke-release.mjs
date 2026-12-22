#!/usr/bin/env bun
/**
 * Install a packed release like a user would: with install.sh, into an empty
 * home folder, from a local stand-in for GitHub.
 *
 *   bun scripts/smoke-release.mjs agentbridge.tgz
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * GitHub's release addresses, on this machine. `releases` holds the packed files
 * by version. `latest` names the newest and may change while this runs.
 */
export function serveReleases(state) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/releases/latest") {
        const { latest } = state;
        return new Response(null, { status: 302, headers: { location: latest ? `/releases/tag/v${latest}` : "/releases" } });
      }
      const file = state.releases[path.match(/^\/releases\/download\/v(.+)\/agentbridge\.tgz$/)?.[1]];
      if (file) return new Response(Bun.file(file));
      return new Response("", { status: path === "/releases" || path.startsWith("/releases/tag/") ? 200 : 404 });
    },
  });
  return { url: `${server.url.origin}/releases`, stop: () => server.stop(true) };
}

/** An empty home folder with only Bun. The folder of the real Bun may hold a real abg. */
export function createHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agentbridge-home-")));
  mkdirSync(join(home, "runtime"));
  symlinkSync(process.execPath, join(home, "runtime/bun"));
  return home;
}

/** Run a command as the owner of that folder. */
export async function runAs(home, releases, command, path = `${home}/.bun/bin:${home}/runtime:/usr/bin:/bin`) {
  const child = Bun.spawn(command, {
    env: { HOME: home, PATH: path, AGENTBRIDGE_RELEASES: releases, AGENTBRIDGE_STATE_DIR: join(home, "state") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, output: out + err };
}

if (import.meta.main) {
  const file = resolve(process.argv[2] ?? "agentbridge.tgz");
  const manifest = spawnSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf-8" });
  if (manifest.status !== 0) throw new Error(`Could not read ${file}`);
  const { name, version } = JSON.parse(manifest.stdout);
  const wanted = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).version;
  const server = serveReleases({ latest: version, releases: { [version]: file } });
  const home = createHome();
  try {
    const check = async (command, expected) => {
      const { code, output } = await runAs(home, server.url, command);
      if (code !== 0 || !output.includes(expected)) throw new Error(`${command.join(" ")} did not print "${expected}":\n${output}`);
    };
    await check(["sh", join(root, "install.sh")], `Installing AgentBridge ${wanted}...\nDone.`);
    await check(["abg", "--version"], `agentbridge v${wanted}\n`);
    await check(["abg", "update"], `AgentBridge ${wanted} is the latest version.`);
    // For a newer release, that command runs the script in the package.
    await check(["sh", `${home}/.bun/install/global/node_modules/${name}/install.sh`], `Installing AgentBridge ${wanted}...\nDone.`);
    console.log(`smoke-release OK: ${file} installs and starts as AgentBridge ${wanted}`);
  } finally {
    server.stop();
    rmSync(home, { recursive: true, force: true });
  }
}
