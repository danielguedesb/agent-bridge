/**
 * `abg update` installs the latest GitHub release of this project.
 *
 * npm is never asked. This project isn't published there, and a package with a
 * similar name belongs to someone else.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cliInvocationName } from "../cli-invocation";
import { PROJECT_URL, VERSION } from "../project";
import { isStableUpgrade, isStableVersion } from "../version-utils";
import { findPackageRoot } from "./pkg-root";
import { isInsideRepoCheckout, pluginCacheRoot } from "./plugin-cache";

const RELEASES_URL = `${PROJECT_URL}/releases`;

/** Version of the latest release. Null if there is none or GitHub doesn't answer. */
export async function latestRelease(fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<string | null> {
  try {
    // GitHub forwards this address to the release itself. install.sh does the same.
    const latest = `${process.env.AGENTBRIDGE_RELEASES || RELEASES_URL}/latest`;
    const { ok, url } = await fetchImpl(latest, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
    const version = url.split("/releases/tag/v")[1] ?? "";
    return ok && isStableVersion(version) ? version : null;
  } catch {
    return null;
  }
}

/** Install the latest release if it is newer. Tells whether it did, and throws if it can't. */
export async function update(): Promise<boolean> {
  const latest = await latestRelease();
  if (!latest) throw new Error(`Could not find the latest release. Check your connection or open ${RELEASES_URL}`);
  if (!isStableUpgrade(VERSION, latest)) {
    console.log(latest === VERSION ? `AgentBridge ${VERSION} is the latest version.` : `You have AgentBridge ${VERSION}. The latest release is ${latest}.`);
    return false;
  }

  const root = findPackageRoot();
  if (isInsideRepoCheckout(root)) console.log(`This replaces the version that runs from ${root}. The folder stays as it is.`);
  // Like the first time. The script explains what goes wrong, if anything.
  const { status } = spawnSync("sh", [join(root, "install.sh"), latest], { stdio: "inherit" });
  if (status !== 0) throw new Error("The update did not finish. The reason is above.");
  if (existsSync(pluginCacheRoot())) {
    console.log("If you use the Claude Code plugin, run /plugin marketplace update agentbridge and /reload-plugins in Claude Code.");
  }
  return true;
}

export async function runUpdate(args: string[]) {
  const usage = `Usage: ${cliInvocationName()} update

Installs the latest release from ${RELEASES_URL}
Agents that are running keep the old version until you restart them.`;
  if (args.includes("--help") || args.includes("-h")) return console.log(usage);
  if (args.length) throw new Error(usage);
  await update();
}
