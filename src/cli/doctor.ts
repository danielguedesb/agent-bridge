import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { MARKETPLACE_NAME, PLUGIN_NAME } from "../cli";
import { pluginCacheRoot } from "./plugin-cache";
import {
  BUILD_INFO,
  formatBuildInfo,
  hasValidCodeHash,
  runtimeContractComparisonBasis,
  sameRuntimeContract,
  type AgentBridgeBuildInfo,
} from "../build-info";
import { cliInvocationName } from "../cli-invocation";
import { ConfigService, applyBudgetEnvOverrides, DEFAULT_BUDGET_CONFIG } from "../config-service";
import { resolveGuardHardHint } from "../budget/render";
import { fetchDaemonStatus } from "../daemon-status";
import { inspectAgentBridgeEnv } from "../env-guard";
import {
  parsePairFlag,
  type PairResolution,
  type ReadOnlyPairResolution,
  resolvePairReadOnly,
} from "../pair-resolver";
import { readRawCurrentThread, readUsableCurrentThread } from "../thread-state";
import { scanResumePollution } from "../resume-pollution";
import {
  commandMatchesManagedCodexTui,
  listManagedCodexTuiProcesses,
  type ManagedCodexTuiProcess,
} from "../process-lifecycle";
import type { DaemonStatus } from "../control-protocol";

// "skip" = not applicable in the current state (e.g. daemon not running): a
// single root cause must not fan out into three stacked WARNs that bury the
// real signal.
type CheckStatus = "ok" | "warn" | "fail" | "skip";

const LARGE_LOG_WARN_BYTES = 100 * 1024 * 1024;

interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  /** Action to take after a warning or failure. */
  hint?: string;
}

interface DoctorReport {
  cwd: string;
  pair: {
    pairId: string;
    name: string;
    manual: boolean;
    slot: number | null;
    stateDir: string;
    ports: PairResolution["ports"];
  };
  env: ReturnType<typeof inspectAgentBridgeEnv>;
  daemon: {
    health: DaemonStatus | null;
    ready: DaemonStatus | null;
    buildDrift: boolean | null;
  };
  tui: {
    /** Managed Codex TUIs attached to THIS pair's proxy. */
    attachedHere: Array<{ pid: number; remoteUrl: string | null }>;
    /** Managed Codex TUIs attached to a DIFFERENT pair/proxy (likely another cwd). */
    attachedElsewhere: Array<{ pid: number; remoteUrl: string | null }>;
  };
  checks: DoctorCheck[];
}

export async function runDoctor(args: string[] = []) {
  if (args[0] === "resume-pollution") {
    runResumePollution(args.slice(1));
    return;
  }

  const json = args.includes("--json");
  const agent = args.includes("--agent");
  const { pairFlag, rest } = parsePairFlag(args.filter((arg) => arg !== "--json" && arg !== "--agent"));
  const unknown = rest.filter((arg) => arg.startsWith("-"));
  if (unknown.length > 0) {
    console.error(`Unknown doctor option(s): ${unknown.join(", ")}`);
    console.error("Usage: abg doctor [--pair <name|id>] [--json] [--agent]");
    process.exit(1);
  }

  // READ-ONLY pair resolution. The old path went through applyPairEnv →
  // resolvePair, which ALLOCATES and persists a registry entry for a new cwd
  // and refuses to run at all when the slot's port is occupied — a diagnostic
  // command must never mutate the state it is diagnosing, and must keep
  // working precisely when things are broken.
  let resolution: ReadOnlyPairResolution;
  try {
    resolution = resolvePairReadOnly(pairFlag);
  } catch (err: any) {
    console.error(`[agentbridge] ${err.message}`);
    process.exit(1);
  }

  const report = await buildDoctorReport(resolution.pair, resolution.registered);
  if (agent) {
    report.checks.push({
      name: "agent backend",
      status: "warn",
      detail: "--agent is reserved for read-only delegated analysis; static diagnostics were run locally in this build.",
    });
  }

  // Scriptability: FAIL checks must be observable without parsing stdout.
  if (report.checks.some((check) => check.status === "fail")) {
    process.exitCode = 1;
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printDoctorReport(report);
}

function runResumePollution(args: string[]) {
  const json = args.includes("--json");
  const apply = args.includes("--apply");
  const codexHomeIndex = args.indexOf("--codex-home");
  const codexHome = codexHomeIndex >= 0 ? args[codexHomeIndex + 1] : undefined;
  if (codexHomeIndex >= 0 && !codexHome) {
    console.error("Usage: abg doctor resume-pollution [--json] [--apply] [--codex-home <path>]");
    process.exit(1);
  }
  const report = scanResumePollution({ codexHome, apply });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const renameCount = report.candidates.filter((c) => c.action === "rename").length;
  const deleteCount = report.candidates.filter((c) => c.action === "delete").length;
  console.log(
    `Resume pollution scan: ${report.candidates.length} candidate(s) ` +
      `(${renameCount} rename, ${deleteCount} delete) from ${report.dbPath}`,
  );
  if (report.backupDir) console.log(`Backup: ${report.backupDir}`);
  for (const candidate of report.candidates) {
    if (candidate.action === "delete") {
      const verb = apply ? "deleted" : "would delete";
      console.log(`${verb} ${candidate.id}: ${candidate.reason}`);
    } else {
      const verb = apply ? "updated" : "would rename";
      console.log(`${verb} ${candidate.id}: ${candidate.reason}`);
      console.log(`  title: ${candidate.replacementTitle}`);
    }
  }
  if (apply) {
    console.log(`Applied: ${report.renamed} renamed, ${report.deleted} deleted.`);
  } else if (report.candidates.length > 0) {
    console.log(
      "Dry-run only. Re-run with --apply to rename/delete Codex sessions after backing up state.",
    );
  }
}

async function buildDoctorReport(pair: PairResolution, registered: boolean): Promise<DoctorReport> {
  const cwd = process.cwd();
  // Echo whichever name the user invoked (abg | agentbridge) in every actionable
  // hint, so doctor's guidance matches kill/budget — see cli-invocation.ts.
  const cli = cliInvocationName();
  const env = inspectAgentBridgeEnv({ cwd, env: process.env });
  const [health, ready] = registered
    ? await Promise.all([
        fetchDaemonStatus(pair.ports.controlPort, "/healthz"),
        fetchDaemonStatus(pair.ports.controlPort, "/readyz"),
      ])
    : [null, null];
  // Drift keys on the runtime contract (version/commit/contractVersion), not the
  // bundle kind — a dist daemon vs a plugin launcher is not real drift.
  // A source-mode launcher (bun src/cli.ts …) is unstamped — "source" never
  // equals a real commit, so comparing would show drift on every dev run.
  const launcherStamped = BUILD_INFO.commit !== "source";
  const buildDrift = !launcherStamped
    ? null
    : health?.build
      ? !sameRuntimeContract(health.build, BUILD_INFO)
      : health
        ? true
        : null;
  const rawThread = readRawCurrentThread(pair.stateDir);
  const usableThread = readUsableCurrentThread({
    stateDir: pair.stateDir,
    pairId: pair.manual ? null : pair.pairId,
    pairName: pair.name,
    cwd,
  });

  const checks: DoctorCheck[] = [];
  checks.push({
    name: "pair registration",
    status: registered ? "ok" : "warn",
    detail: registered
      ? pair.manual
        ? "manual mode (explicit env)"
        : `registered as ${pair.pairId}`
      : `not registered yet — would be ${pair.pairId} (created on first launch)`,
    hint: registered
      ? undefined
      : `Run ${cli} claude to register a pair in this directory. The remaining checks assume it has yet to start.`,
  });
  checks.push({
    name: "env",
    status: env.ok ? "ok" : "fail",
    detail: env.ok ? "AgentBridge env matches cwd" : env.reasons.join("; "),
    hint: env.ok
      ? undefined
      : `Session variables belong to another directory. Open a fresh shell in your project and run ${cli} claude.`,
  });
  checks.push(configParseabilityCheck(cwd, cli));
  checks.push(budgetStrategyGuardCheck(cwd));
  checks.push({
    name: "daemon health",
    status: health ? "ok" : "warn",
    detail: health
      ? `healthz reachable pid=${health.pid}`
      : registered
        ? `no daemon reachable on :${pair.ports.controlPort}`
        : "n/a — pair not registered",
    hint: health ? undefined : `Run ${cli} claude or ${cli} codex to start the daemon.`,
  });
  // Daemon-dependent checks collapse to skip when the daemon is not running:
  // one root cause must not stack three WARNs.
  checks.push({
    name: "daemon readiness",
    status: ready ? "ok" : health ? "warn" : "skip",
    detail: ready
      ? `ready thread=${ready.threadId ?? "none"}`
      : health
        ? "readyz is not OK"
        : "n/a — daemon not running",
    hint:
      !ready && health
        ? "The daemon is running while the Codex app-server starts. Retry shortly, then check the daemon log if the problem persists."
        : undefined,
  });
  // P1 #5: surface the captured Codex app-server identity (version/platform).
  // null until the first initialize handshake — informational, never a failure.
  const appServerInfo = health?.appServerInfo ?? null;
  checks.push({
    name: "codex app-server",
    status: health ? "ok" : "skip",
    detail: !health
      ? "n/a — daemon not running"
      : appServerInfo
        ? `version=${appServerInfo.version ?? "unknown"}` +
          (appServerInfo.platformOs ? ` platform=${appServerInfo.platformOs}` : "")
        : "not captured yet — connect Codex (initialize handshake) to populate",
    hint:
      health && appServerInfo && appServerInfo.version === null
        ? "Cannot parse the app-server version from userAgent. If Codex was just upgraded, check the version-coupling checklist in codex-adapter."
        : undefined,
  });
  const drift = buildDrift === true ? describeBuildDrift(health?.build, BUILD_INFO, cli) : null;
  checks.push({
    name: "build drift",
    status: buildDrift === false ? "ok" : buildDrift === true ? "fail" : "skip",
    detail:
      buildDrift === false
        ? `runtime matches launcher ${formatBuildInfo(BUILD_INFO)}`
        : drift
          ? drift.detail
          : launcherStamped
            ? "n/a — daemon not running"
            : "n/a — launcher running from source (unstamped)",
    hint: drift?.hint,
  });
  checks.push(artifactAlignmentCheck());
  checks.push({
    name: "current thread",
    status: usableThread ? "ok" : rawThread ? "warn" : registered ? "warn" : "skip",
    detail: usableThread
      ? `current=${usableThread.threadId}`
      : rawThread
        ? rawThread.status === "current"
          ? `stored ${rawThread.threadId} has no rollout file yet`
          : `stored ${rawThread.threadId} is still ${rawThread.status} (no first response yet)`
        : registered
          ? "no current-thread.json for this pair"
          : "n/a — pair not registered",
    hint: usableThread
      ? undefined
      : rawThread
        ? "The thread may be waiting for its first reply or rollout file. " +
          `If ${cli} codex fails to resume, start a new thread with ${cli} codex --new.`
        : registered
          ? "Codex records its first thread automatically once you connect and start one."
          : undefined,
  });

  // Cross-pair Codex TUI scan: this is the half of the waiting-state diagnosis
  // that `formatWaitingForCodexTuiMessage` points users to ("For diagnostics:
  // abg doctor"). A Codex TUI started from a different cwd belongs to a
  // different pair (a different proxy port) and will NEVER bridge here — the #1
  // pairing pitfall. Surface both "attached here" and "attached elsewhere".
  const pairProxyUrl = `ws://127.0.0.1:${pair.ports.proxyPort}`;
  const managedTuis = listManagedCodexTuiProcesses();
  const attachedHere: ManagedCodexTuiProcess[] = [];
  const attachedElsewhere: ManagedCodexTuiProcess[] = [];
  for (const tui of managedTuis) {
    if (commandMatchesManagedCodexTui(tui.command, pairProxyUrl)) {
      attachedHere.push(tui);
    } else {
      attachedElsewhere.push(tui);
    }
  }

  checks.push({
    name: "codex tui (this pair)",
    status: attachedHere.length > 0 ? "ok" : "warn",
    detail:
      attachedHere.length > 0
        ? `${attachedHere.length} attached to ${pairProxyUrl} (pid ${attachedHere.map((t) => t.pid).join(", ")})`
        : `no managed Codex TUI attached to this pair's proxy ${pairProxyUrl}`,
    hint:
      attachedHere.length > 0
        ? undefined
        : `Open another terminal in this directory and run ${cli} codex to connect to this pair.`,
  });
  checks.push({
    name: "codex tui (other pairs)",
    status: attachedElsewhere.length > 0 ? "warn" : "ok",
    detail:
      attachedElsewhere.length > 0
        ? `${attachedElsewhere.length} managed Codex TUI(s) attached to a DIFFERENT pair/proxy — likely started from another cwd, will not bridge here: ` +
          attachedElsewhere.map((t) => `pid ${t.pid}→${t.remoteUrl ?? "?"}`).join(", ")
        : "no managed Codex TUI attached to another pair",
    hint:
      attachedElsewhere.length > 0
        ? `These TUIs belong to independent pairs in other directories. To stop one, run ${cli} kill from its directory.`
        : undefined,
  });

  for (const [name, path] of [
    ["daemon log", pair.stateDir.logFile],
    ["codex wrapper log", pair.stateDir.codexWrapperLogFile],
  ] as const) {
    checks.push(logCheck(name, path, cli));
  }

  return {
    cwd,
    pair: {
      pairId: pair.pairId,
      name: pair.name,
      manual: pair.manual,
      slot: pair.slot,
      stateDir: pair.stateDir.dir,
      ports: pair.ports,
    },
    env,
    daemon: { health, ready, buildDrift },
    tui: {
      attachedHere: attachedHere.map((t) => ({ pid: t.pid, remoteUrl: t.remoteUrl })),
      attachedElsewhere: attachedElsewhere.map((t) => ({ pid: t.pid, remoteUrl: t.remoteUrl })),
    },
    checks,
  };
}

/**
 * Drift annotation for the "build drift" check: surface WHICH identity decided
 * the verdict (same basis as sameRuntimeContract). A codeHash-basis drift is a
 * real code difference; a commit-stamp-basis drift involves a legacy build
 * without codeHash, where the squash-merge stamp lag can produce a false
 * positive on byte-identical code. Pure (no I/O) so the wording is testable.
 */
export function describeBuildDrift(
  runtime: AgentBridgeBuildInfo | null | undefined,
  launcher: AgentBridgeBuildInfo,
  cli = "abg",
): { detail: string; hint: string } {
  const basis = runtimeContractComparisonBasis(runtime, launcher);
  const baseDetail = `runtime ${formatBuildInfo(runtime)} differs from launcher ${formatBuildInfo(launcher)}`;
  const baseHint =
    "The daemon may have started from an older CLI or Claude Code window. Active sessions can continue. " +
    `After they finish, run ${cli} kill and then ${cli} claude to align the builds.`;
  if (basis === "codeHash") {
    return { detail: `${baseDetail} [compared by codeHash — real code difference]`, hint: baseHint };
  }
  return {
    detail: `${baseDetail} [compared by commit stamp — legacy build without codeHash]`,
    hint:
      baseHint +
      " A legacy build lacks a codeHash. A squash merge can leave its commit stamp behind even when the code matches. " +
      "Upgrade both builds to compare by codeHash.",
  };
}

/** One deployed artifact's embedded identity stamps. */
export interface ArtifactStamp {
  label: string;
  commit: string;
  /** null on legacy artifacts built before codeHash stamping. */
  codeHash: string | null;
}

/** Usable code identity: present, non-empty, not the "source" sentinel. */
function isUsableCodeHash(hash: string | null): hash is string {
  return typeof hash === "string" && hash.length > 0 && hash !== "source";
}

/**
 * Pure alignment verdict over collected artifact stamps — same code-identity
 * basis as the runtime drift detection (sameRuntimeContract): when EVERY
 * artifact carries a codeHash, compare codeHashes and ignore the commit stamps
 * entirely (the stamps legitimately differ across squash-merge re-stamps of
 * identical code — the live doctor false positive). Only when a legacy
 * artifact lacks a codeHash do we fall back to the historical stamp
 * comparison, annotated as such.
 */
export function evaluateArtifactAlignment(stamps: ArtifactStamp[], cli = "abg"): DoctorCheck {
  if (stamps.length < 2) {
    return {
      name: "artifact alignment",
      status: "skip",
      detail: "n/a — fewer than two stamped artifacts found",
    };
  }

  const recovery = `Run ${cli} update. In your project, run ${cli} init and reopen Claude Code.`;
  if (stamps.every((stamp) => isUsableCodeHash(stamp.codeHash))) {
    const rendered = stamps.map((stamp) => `${stamp.label}=${stamp.codeHash}`).join(", ");
    if (new Set(stamps.map((stamp) => stamp.codeHash)).size === 1) {
      return { name: "artifact alignment", status: "ok", detail: `codeHash basis: ${rendered}` };
    }
    return {
      name: "artifact alignment",
      status: "fail",
      detail: `deployed artifacts contain DIFFERENT code (codeHash basis): ${rendered}`,
      hint: "Mismatched builds can replace each other’s daemons and interrupt sessions. " + recovery,
    };
  }

  // Legacy fallback: at least one artifact predates codeHash stamping.
  const rendered = stamps.map((stamp) => `${stamp.label}=${stamp.commit}`).join(", ");
  if (new Set(stamps.map((stamp) => stamp.commit)).size === 1) {
    return {
      name: "artifact alignment",
      status: "ok",
      detail: `legacy commit-stamp basis: ${rendered}`,
    };
  }
  return {
    name: "artifact alignment",
    status: "fail",
    detail: `deployed artifacts are at DIFFERENT builds (legacy commit-stamp basis): ${rendered}`,
    hint:
      "Legacy builds lack a codeHash, so stamp differences after a squash merge may be harmless. " +
      "Actual build differences can interrupt sessions. " + recovery,
  };
}

/** Claude Code can load a plugin in place while keeping older copies in its cache. */
function pluginFolders(): { label: string; folder: string }[] {
  try {
    const output = execFileSync("claude", ["plugin", "list", "--json"], {
      encoding: "utf8",
      env: process.env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    const plugins: unknown = JSON.parse(output);
    if (Array.isArray(plugins)) {
      const id = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
      const plugin = plugins.find((entry) => entry?.id === id && entry.enabled !== false);
      if (!plugin) return [];
      const folder = [plugin.readFromFolder, plugin.installPath].find((path) => typeof path === "string" && path);
      if (folder) return [{ label: "claude-plugin", folder }];
    }
  } catch {
    // Older versions may not support JSON. Fall back to the remaining cache entries.
  }

  const root = pluginCacheRoot();
  try {
    return readdirSync(root)
      .filter((version) => !existsSync(join(root, version, ".orphaned_at")))
      .map((version) => ({ label: `plugin-cache@${version}`, folder: join(root, version) }));
  } catch {
    return [];
  }
}

/** Compare the launcher, global CLI and the plugin Claude Code loads. */
function artifactAlignmentCheck(): DoctorCheck {
  const stamps: ArtifactStamp[] = [];
  if (BUILD_INFO.commit !== "source") {
    stamps.push({
      label: `launcher(${BUILD_INFO.bundle})`,
      commit: BUILD_INFO.commit,
      codeHash: hasValidCodeHash(BUILD_INFO) ? (BUILD_INFO.codeHash ?? null) : null,
    });
  }
  const bin = Bun.which("agentbridge") ?? Bun.which("abg");
  if (bin) {
    try {
      const stamp = extractBundleStamp(realpathSync(bin));
      if (stamp) stamps.push({ label: "global-cli", ...stamp });
    } catch {}
  }
  for (const { label, folder } of pluginFolders()) {
    const stamp = extractBundleStamp(join(folder, "server", "daemon.js"));
    if (stamp) stamps.push({ label, ...stamp });
  }

  return evaluateArtifactAlignment(stamps, cliInvocationName());
}

/**
 * Extract both embedded identity stamps from a built bundle. The commit stamp
 * is required (its absence means "not a stamped AgentBridge bundle", matching
 * the old extractBundleCommit contract); the codeHash stamp is null on legacy
 * bundles built before codeHash stamping.
 */
function extractBundleStamp(path: string): { commit: string; codeHash: string | null } | null {
  try {
    const text = readFileSync(path, "utf-8");
    const commit = text.match(/commit:\s*defineString\("([^"]+)",\s*"source"\)/)?.[1] ?? null;
    if (!commit) return null;
    const codeHash = text.match(/codeHash:\s*defineString\("([^"]+)",\s*"source"\)/)?.[1] ?? null;
    return { commit, codeHash };
  } catch {
    return null;
  }
}

/**
 * Config parseability + whether custom values are actually in effect. A corrupt
 * config.json silently reverts the user's custom budget/idle thresholds to
 * defaults at startup (P1); surface that loudly here so doctor — run by someone
 * already stuck — can see it instead of chasing why their thresholds "don't work".
 */
function configParseabilityCheck(cwd: string, cli: string): DoctorCheck {
  const desc = new ConfigService(cwd).describeConfig();
  if (desc.state === "absent") {
    return {
      name: "config.json",
      status: "ok",
      detail: `no project config at ${desc.path} — built-in defaults in effect`,
    };
  }
  if (desc.state === "corrupt") {
    return {
      name: "config.json",
      status: "warn",
      detail: `unparseable at ${desc.path} (${desc.reason}) — custom thresholds NOT in effect, using defaults`,
      hint:
        "The bridge is using default budget and idle settings. " +
        `Correct the JSON syntax or field types in config.json, then restart with ${cli} claude.`,
    };
  }
  return {
    name: "config.json",
    status: "ok",
    detail: desc.customValues
      ? `parsed at ${desc.path} — custom values in effect`
      : `parsed at ${desc.path} — all values match defaults`,
  };
}

/**
 * Default dynamic-line target utilization (design §3.1), used as the fallback
 * when a caller does not pass an explicit targetUtil. The resolved value comes
 * from `budget.maximize.targetUtil` (config + env); this mirrors the package
 * default in DEFAULT_BUDGET_CONFIG.maximize.targetUtil (v3.2: 98).
 */
export const V3_DEFAULT_TARGET_UTIL = DEFAULT_BUDGET_CONFIG.maximize.targetUtil;

/**
 * Pure verdict for the budget-target doctor check (v3.2). The bridge paces
 * toward `targetUtil`; the OUTER quota-guard hard line is the last fuse. When
 * the guard line covers targetUtil it is fine (OK). When the guard line is BELOW
 * targetUtil, the band above the guard is unreachable for Claude (the guard
 * hard-stops the process first). With the v3.2 default (guard 99 ≥ target 98)
 * the covered case is the norm (OK); the below-target case fires only when a user
 * lowers the guard below targetUtil — a real misconfiguration that defeats the
 * feature, so it warns (REAL-3: the bridge never crosses the guard).
 */
export function evaluateBudgetStrategyGuard(
  guardHardPct: number,
  targetUtilPct: number = V3_DEFAULT_TARGET_UTIL,
): DoctorCheck {
  if (guardHardPct >= targetUtilPct) {
    return {
      name: "budget target",
      status: "ok",
      detail:
        `dynamic line → targetUtil ${targetUtilPct}%; outer guard hard line ${guardHardPct}% covers it`,
    };
  }
  return {
    name: "budget target",
    status: "warn",
    detail:
      `outer quota-guard hard line (${guardHardPct}%) is below targetUtil (${targetUtilPct}%) — ` +
      `the ${guardHardPct}→${targetUtilPct}% band is unreachable for Claude`,
    hint:
      `The external quota-guard limit stops Claude at ${guardHardPct}%, before the ${targetUtilPct}% target. ` +
      "The display reflects this limit. Only the external BUDGET_HARD setting can raise it.",
  };
}

/**
 * IO shell: read the project budget config (with env overrides, matching what
 * the daemon would run with) and the guard hard-line display hint.
 */
function budgetStrategyGuardCheck(cwd: string): DoctorCheck {
  const config = new ConfigService(cwd).loadOrDefault();
  const budget = applyBudgetEnvOverrides(config.budget);
  return evaluateBudgetStrategyGuard(
    resolveGuardHardHint(),
    budget.maximize.targetUtil,
  );
}

function logCheck(name: string, path: string, cli: string): DoctorCheck {
  if (!existsSync(path)) {
    return {
      name,
      status: "warn",
      detail: `missing: ${path}`,
      hint: "The process creates its log on first launch. A missing log is normal before then.",
    };
  }
  const stat = statSync(path);
  if (stat.size > LARGE_LOG_WARN_BYTES) {
    return {
      name,
      status: "warn",
      detail:
        `${path} (${stat.size} bytes, oversized; stop the pair, rebuild/reinstall, then rotate or remove this log)`,
      hint: `Run ${cli} kill to stop the pair, remove the oversized log, then restart.`,
    };
  }
  return { name, status: "ok", detail: `${path} (${stat.size} bytes)` };
}

/** Render the doctor report. Pure (no I/O) so the exact shape is unit-testable. */
export function formatDoctorReport(report: DoctorReport): string[] {
  const lines: string[] = [];
  lines.push(`AgentBridge doctor: ${report.pair.pairId}`);
  lines.push(`cwd: ${report.cwd}`);
  lines.push(`state: ${report.pair.stateDir}`);
  lines.push(`ports: ${report.pair.ports.appPort}/${report.pair.ports.proxyPort}/${report.pair.ports.controlPort}`);
  for (const check of report.checks) {
    lines.push(`${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}`);
    // Hints only for actionable non-OK checks: an OK line needs no next step,
    // a SKIP is informational, and the reader under stress needs the arrows to
    // mean "act here".
    if ((check.status === "warn" || check.status === "fail") && check.hint) {
      lines.push(`     ↳ ${check.hint}`);
    }
  }

  const fails = report.checks.filter((c) => c.status === "fail");
  const warns = report.checks.filter((c) => c.status === "warn");
  lines.push("");
  if (fails.length === 0 && warns.length === 0) {
    lines.push("All checks passed ✅");
  } else if (fails.length > 0) {
    lines.push(
      `${fails.length} FAIL / ${warns.length} WARN — Address ${fails[0]!.name} first (see ↳ above).`,
    );
  } else {
    lines.push(`${warns.length} WARN, no failures. Some warnings are normal while waiting for a connection. See ↳ above.`);
  }
  return lines;
}

function printDoctorReport(report: DoctorReport) {
  for (const line of formatDoctorReport(report)) {
    console.log(line);
  }
}
