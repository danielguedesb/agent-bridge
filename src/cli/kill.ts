import { stopSessions } from "../team/sessions";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { cliInvocationName } from "../cli-invocation";
import { DaemonLifecycle } from "../daemon-lifecycle";
import { portFromUrl, readUnifiedDaemonRecord } from "../daemon-record";
import { PairError, detectLegacyRootDaemon, listPairDirs, type PairEntry, type PairPorts } from "../pair-registry";
import {
  computeBaseDir,
  findPairForFlag,
  listPairs,
  listPairsForCwd,
  parseKillArgs,
  portsForEntry,
} from "../pair-resolver";
import {
  commandForPid,
  commandMatchesManagedCodexTui,
  findManagedCodexTuiProcesses,
  isProcessAlive,
  listBridgeFrontendProcesses,
  terminateProcessSync,
  type ProcessListEntry,
} from "../process-lifecycle";
import { StateDirResolver } from "../state-dir";

type LogFn = (msg: string) => void;

export interface StopResult {
  label: string;
  /** "appPort/proxyPort/controlPort" for display. */
  portsLabel: string;
  daemonKilled: boolean;
  tuiKilled: boolean;
  teamStopped?: number;
  /** Buffered per-target log lines (printed only when something happened). */
  details: string[];
  error?: unknown;
}

export async function runKill(args: string[] = []) {
  const argError = validateKillArgs(args);
  if (argError === "help") {
    printKillUsage();
    return;
  }
  if (argError) {
    console.error(`Error: ${argError}`);
    printKillUsage();
    process.exit(1);
  }

  const parsed = parseKillArgs(args);

  if (parsed.pairFlag !== undefined && parsed.all) {
    console.error('Error: use either "--pair <name>" or "--all", not both.');
    process.exit(1);
  }

  const base = computeBaseDir();
  console.log("AgentBridge Kill — stopping AgentBridge pair processes\n");

  // Echo back whichever name the user invoked (abg | agentbridge) so the whole
  // stop → restart journey reads consistently — see cli-invocation.ts.
  const cli = cliInvocationName();
  const results: StopResult[] = [];
  let restartCommand = `${cli} claude`;
  if (parsed.pairFlag !== undefined) {
    // The friendly name is scoped to the current directory (same name elsewhere
    // is a different pair); findPairForFlag composes it with the cwd, falling
    // back to a raw pairId match for an id copied from `abg pairs` — same cwd only.
    let pair: PairEntry | null;
    try {
      pair = findPairForFlag(base, process.cwd(), parsed.pairFlag);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    if (!pair) {
      console.log(`No such pair: "${parsed.pairFlag}" in ${process.cwd()}`);
      printKnownPairs(base);
      return;
    }
    restartCommand = `${cli} --pair ${pair.name ?? parsed.pairFlag} claude`;
    results.push(await stopPairEntry(base, pair));
  } else if (parsed.all) {
    // The registry is exactly the state that gets corrupted when things go
    // wrong — the recovery command must not depend on what it is recovering.
    // On a corrupt registry, degrade to the directory scan below so everything
    // stoppable still gets stopped.
    let registered: PairEntry[] = [];
    try {
      registered = listPairs(base);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`⚠️  Cannot read pair registry (${message}). Scanning state directories to stop all pairs found.`);
    }
    for (const pair of registered) {
      results.push(await stopPairEntry(base, pair));
    }
    // Third enumeration source: state dirs on disk with NO registry entry
    // (old builds, resurrected log dirs, corrupt registry). Daemons in these
    // were previously unkillable by ANY CLI command — and without a killed
    // sentinel written here, a surviving frontend would relaunch them.
    const registeredIds = new Set(registered.map((pair) => pair.pairId));
    for (const dirName of listPairDirsSafe(base)) {
      if (registeredIds.has(dirName)) continue;
      const stateDir = new StateDirResolver(join(base, "pairs", dirName));
      results.push(await stopStateDir(`${dirName} (unregistered)`, stateDir, portsFromStateDir(stateDir)));
    }
    const legacy = detectLegacyRootDaemon(base);
    if (legacy) {
      results.push(await stopStateDir("(legacy-root)", new StateDirResolver(base), {
        appPort: 4500,
        proxyPort: 4501,
        controlPort: legacy.controlPort,
      }));
    }
  } else {
    // Same corrupt-registry degradation as --all: the no-arg path is what a
    // stuck user types FIRST — it must not be the only path that crashes.
    let cwdPairs: PairEntry[] = [];
    try {
      cwdPairs = listPairsForCwd(base, process.cwd());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(
        `⚠️  Cannot read pair registry (${message}) or locate pairs by directory. ` +
          `Run ${cli} kill --all to scan state directories and stop every pair found.`,
      );
      process.exitCode = 2;
    }
    for (const pair of cwdPairs) {
      results.push(await stopPairEntry(base, pair));
    }
    const legacy = detectLegacyRootDaemon(base);
    if (legacy) {
      results.push(await stopStateDir("(legacy-root)", new StateDirResolver(base), {
        appPort: 4500,
        proxyPort: 4501,
        controlPort: legacy.controlPort,
      }));
    }
    if (results.length === 0) {
      console.log(`No AgentBridge pairs registered for current directory: ${process.cwd()}`);
      console.log(`Use \`${cli} kill all\` or \`${cli} kill --all\` to stop pairs from every directory.`);
      return;
    }
  }

  printSummary(results, restartCommand);
}

function validateKillArgs(args: string[]): string | "help" | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "all") continue;
    if (arg === "--all") continue;
    if (arg === "--pair") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        return 'Missing value for "--pair".';
      }
      i++;
      continue;
    }
    if (arg.startsWith("--pair=")) {
      if (arg.slice("--pair=".length).length === 0) {
        return 'Missing value for "--pair".';
      }
      continue;
    }
    return `Unknown kill argument: ${arg}`;
  }
  return null;
}

function printKillUsage() {
  console.log(`
Usage: abg kill [--all]
       abg kill all
       abg [--pair <name|id>] kill

Stops AgentBridge daemon/TUI processes.

Options:
  --pair <name|id>  Stop only one pair — a cwd-scoped name (e.g. "main") or the
                    same pair id when run from that directory.
  all, --all        Stop all registered pairs and any legacy-root daemon.
  --help, -h        Show this help message.

No arguments stop this directory's registered pairs and any legacy-root daemon.
`.trim());
}

export async function stopPairEntry(base: string, pair: PairEntry): Promise<StopResult> {
  const ports = portsForEntry(pair);
  const stateDir = new StateDirResolver(join(base, "pairs", pair.pairId));
  return stopStateDir(pair.pairId, stateDir, ports);
}

function listPairDirsSafe(base: string): string[] {
  try {
    return listPairDirs(base);
  } catch {
    return [];
  }
}

/**
 * Best-effort port recovery for an UNREGISTERED state dir (no slot to compute
 * from): read what the daemon advertised in its unified daemon.json record
 * (falling back to the legacy status.json). Zeroes are fine — kill() targets the
 * pid, not the ports.
 */
function portsFromStateDir(stateDir: StateDirResolver): PairPorts {
  const record = readUnifiedDaemonRecord({
    daemonRecordFile: stateDir.daemonRecordFile,
    pidFile: stateDir.pidFile,
    statusFile: stateDir.statusFile,
  });
  if (!record) return { appPort: 0, proxyPort: 0, controlPort: 0 };
  return {
    // Prefer the explicit ports triple; fall back to parsing the URLs so a
    // synthesized legacy record (ports derived from proxyUrl/appServerUrl) and a
    // native daemon.json agree.
    appPort: record.ports?.appPort ?? portFromUrl(record.appServerUrl) ?? 0,
    proxyPort: record.ports?.proxyPort ?? portFromUrl(record.proxyUrl) ?? 0,
    controlPort: record.ports?.controlPort ?? 0,
  };
}

async function stopStateDir(label: string, stateDir: StateDirResolver, ports: PairPorts): Promise<StopResult> {
  const portsLabel = `${ports.appPort}/${ports.proxyPort}/${ports.controlPort}`;
  // Buffer instead of printing: a kill sweep over many idle pairs used to emit
  // 3+ "nothing to do" lines per pair, drowning the few targets that actually
  // stopped something. The caller prints details only for targets that acted.
  const details: string[] = [];
  const log: LogFn = (msg) => details.push(msg);

  try {
    const lifecycle = new DaemonLifecycle({
      stateDir,
      controlPort: ports.controlPort,
      log,
    });

    const teamStopped = await stopSessions(stateDir.dir);
    if (teamStopped) log(`Stopped ${teamStopped} managed room client(s).`);
    if (existsSync(join(stateDir.dir, "workspace.json")) && !lifecycle.readDaemonRecord() && !existsSync(stateDir.tuiPidFile)) {
      // A room may share port numbers with unrelated processes. It never bound them.
      return { label, portsLabel, daemonKilled: false, tuiKilled: false, teamStopped, details };
    }
    lifecycle.markKilled();
    // Prefer the daemon's own advertised proxyUrl over the slot's computed port:
    // the legacy/manual kill path resolves ports heuristically (e.g. the legacy
    // root daemon is reported as 4501) and a custom CODEX_PROXY_PORT would not
    // match the slot default. The TUI connected to whatever proxyUrl the daemon
    // advertised, so that is the URL the orphan scan must match. Read it from the
    // unified daemon.json record (falling back to legacy status.json) BEFORE
    // killing the daemon (kill() deletes those files). Fall back to the slot port.
    const record = lifecycle.readDaemonRecord();
    const proxyUrl =
      typeof record?.proxyUrl === "string" && record.proxyUrl.length > 0
        ? record.proxyUrl
        : `ws://127.0.0.1:${ports.proxyPort}`;
    const tuiKilled = await killManagedCodexTui(stateDir, proxyUrl, log);
    const daemonKilled = await lifecycle.kill();
    return { label, portsLabel, daemonKilled, tuiKilled, teamStopped, details };
  } catch (error) {
    log(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return { label, portsLabel, daemonKilled: false, tuiKilled: false, details, error };
  }
}

function printKnownPairs(base: string) {
  try {
    const pairs = listPairs(base);
    if (pairs.length === 0) {
      console.log("No pairs registered.");
      return;
    }
    console.log("Known pairs:");
    for (const pair of pairs) {
      const ports = portsForEntry(pair);
      // Name + cwd are the columns the user needs to ACT on this list: pair
      // names are cwd-scoped, so "no such pair here" is only resolvable by
      // seeing where each pair actually lives.
      console.log(
        `  ${pair.pairId} (name=${pair.name ?? "main"}, cwd=${pair.cwd}, slot ${pair.slot}, ports ${ports.appPort}/${ports.proxyPort}/${ports.controlPort})`,
      );
    }
  } catch (error) {
    if (error instanceof PairError) {
      console.log(`Could not read pair registry: ${error.message}`);
      return;
    }
    throw error;
  }
}

function describeStopped(result: StopResult): string {
  const parts: string[] = [];
  if (result.daemonKilled) parts.push("daemon");
  if (result.teamStopped) parts.push(`${result.teamStopped} room client(s)`);
  if (result.tuiKilled) parts.push("Codex TUI");
  return `${result.label} (${parts.join(" + ")})`;
}

/** Summarize stopped, idle and failed targets, including how to restart. */
export function formatKillReport(
  results: StopResult[],
  frontends: ProcessListEntry[],
  restartCommand: string,
): string[] {
  const lines: string[] = [];
  if (results.length === 0) {
    lines.push("No pairs registered.");
    return lines;
  }

  const stopped = results.filter((r) => (r.daemonKilled || r.tuiKilled || r.teamStopped) && !r.error);
  const failed = results.filter((r) => r.error);
  const idle = results.filter((r) => !r.daemonKilled && !r.tuiKilled && !r.teamStopped && !r.error);

  // Per-target detail blocks ONLY for targets where something actually happened —
  // idle pairs collapse into one summary line instead of 3+ noise lines each.
  for (const result of [...stopped, ...failed]) {
    lines.push(`  [${result.label} ${result.portsLabel}]`);
    for (const detail of result.details) lines.push(`    ${detail}`);
  }
  if (stopped.length > 0 || failed.length > 0) lines.push("");

  lines.push(`Targets checked: ${results.length}`);
  if (stopped.length > 0) {
    lines.push(`  ✅ Stopped (${stopped.length}) — ${stopped.map(describeStopped).join(", ")}`);
  }
  if (idle.length > 0) {
    lines.push(`  ⚪ Already idle (${idle.length}) — ${idle.map((r) => r.label).join(", ")}`);
  }
  if (failed.length > 0) {
    lines.push(`  ❌ Failed (${failed.length}) — ${failed.map((r) => r.label).join(", ")} (see log above)`);
  }
  lines.push("");

  if (stopped.length && stopped.every(r => !r.daemonKilled && !r.tuiKilled)) {
    lines.push("Room workspaces preserved. Run abg start to reopen.");
  } else if (stopped.length > 0) {
    // Keep the sibling `codex` hint phrased in the SAME binary name the caller
    // built restartCommand from (its leading token), so kill never mixes
    // `abg claude` with `agentbridge codex`.
    const cliName = restartCommand.split(" ")[0] ?? "abg";
    lines.push("AgentBridge stopped.");
    lines.push(
      `Please restart Claude Code (\`${restartCommand}\`), switch to a new conversation, or run \`/resume\` to fully disconnect.`,
    );
    lines.push(
      "The killed sentinel prevents automatic restarts. " +
        `Run ${restartCommand} or ${cliName} codex to clear it and start a new daemon with the installed version.`,
    );
  } else {
    lines.push("No running AgentBridge daemon or managed Codex TUI found.");
  }

  if (frontends.length > 0) {
    lines.push(
      `⚠️  Claude Code bridge processes still running (${frontends.length}) — PIDs ${frontends.map((f) => f.pid).join(", ")}`,
    );
    lines.push("    These processes stay idle while the daemon is stopped.");
    lines.push("    After upgrading, close and reopen the affected Claude Code windows to load the new plugin.");
  }

  lines.push("Registry entries were preserved. Use `abg pairs rm <name|id>` to stop and release a slot.");
  return lines;
}

function printSummary(results: StopResult[], restartCommand: string) {
  const frontends = listBridgeFrontendProcesses();
  for (const line of formatKillReport(results, frontends, restartCommand)) {
    console.log(line);
  }
  // Scriptability: partial failure must be observable without grepping stdout.
  if (results.some((r) => r.error)) {
    process.exitCode = 2;
  }
}

async function killManagedCodexTui(
  stateDir: StateDirResolver,
  proxyUrl: string,
  log: LogFn,
  gracefulTimeoutMs = 3000,
): Promise<boolean> {
  const pid = readTuiPid(stateDir);
  let killed = false;
  if (!pid) {
    log("No Codex TUI pid file found");
    removeTuiPidFile(stateDir);
  } else if (!isProcessAlive(pid)) {
    log(`Codex TUI pid ${pid} is not alive, cleaning up stale pid file`);
    removeTuiPidFile(stateDir);
  } else if (!isManagedCodexTuiProcess(pid, proxyUrl)) {
    log(`Pid ${pid} is alive but is NOT a managed AgentBridge Codex TUI — refusing to kill. Cleaning up stale pid file.`);
    removeTuiPidFile(stateDir);
  } else {
    log(`Stopping Codex TUI pid ${pid}`);
    terminateProcessSync(pid, { gracefulTimeoutMs, log });
    removeTuiPidFile(stateDir);
    killed = true;
  }

  const orphanCandidates = findManagedCodexTuiProcesses(proxyUrl)
    .filter((entry) => entry.pid !== pid);
  for (const candidate of orphanCandidates) {
    log(`Stopping orphan Codex TUI pid ${candidate.pid} attached to ${proxyUrl}`);
    terminateProcessSync(candidate.pid, { gracefulTimeoutMs, log });
    killed = true;
  }

  removeTuiPidFile(stateDir);
  return killed;
}

function readTuiPid(stateDir: StateDirResolver): number | null {
  try {
    const raw = readFileSync(stateDir.tuiPidFile, "utf-8").trim();
    if (!raw) return null;
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

function removeTuiPidFile(stateDir: StateDirResolver) {
  try {
    unlinkSync(stateDir.tuiPidFile);
  } catch {}
}

function isManagedCodexTuiProcess(pid: number, proxyUrl: string): boolean {
  const cmd = commandForPid(pid);
  return cmd !== null && commandMatchesManagedCodexTui(cmd, proxyUrl);
}
