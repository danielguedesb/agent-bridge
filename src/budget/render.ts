/** Shared by the get_budget MCP tool and the abg budget CLI. */

import { agentWeeklyFiveHourWindowsLeft } from "./burn-view";
import { formatBeijing, formatBeijingClock } from "./format-time";
import type {
  AgentBurnRates,
  AgentUsage,
  BudgetSnapshot,
  BudgetWindowKey,
  BurnRate,
  RunwayEstimate,
} from "./types";

/**
 * Default outer quota-guard hard line (the user's agent-quota-guard
 * BUDGET_HARD default). v3.2: the guard default moved 92→99 (last fuse above the
 * bridge's targetUtil 98). Display-only context for the guard annotation — never
 * feeds any pause/resume decision; AGENTBRIDGE_GUARD_HARD_HINT overrides it.
 */
export const DEFAULT_GUARD_HARD_PCT = 99;

/**
 * Resolve the guard hard-line DISPLAY hint: AGENTBRIDGE_GUARD_HARD_HINT
 * overrides the default; invalid or out-of-range values fall back. Only affects
 * rendering, never the decision layer.
 */
export function resolveGuardHardHint(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.AGENTBRIDGE_GUARD_HARD_HINT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_GUARD_HARD_PCT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) return DEFAULT_GUARD_HARD_PCT;
  return parsed;
}

function formatWindow(window: { util: number; resetEpoch: number } | null, label: string): string {
  if (!window) return `${label} unknown`;
  return `${label} ${window.util}% (reset ${formatBeijing(window.resetEpoch)})`;
}

function formatAgent(name: string, usage: AgentUsage | null, snapshotAt: number): string {
  if (!usage) return `${name} unknown (probe unavailable)`;
  const parts = [
    formatWindow(usage.fiveHour, "5h"),
    formatWindow(usage.weekly, "weekly"),
    `gate ${usage.gateUtil}%`,
    `warn ${usage.warnUtil}%`,
  ];
  if (usage.rateLimitedUntil > 0) {
    parts.push(`rate-limited until ${formatBeijing(usage.rateLimitedUntil)}`);
  }
  if (usage.parsedVia === "positional") {
    parts.push("⚠️ Window identified by position");
  }
  // Data age, not poll age: a stale probe cache served at poll time carries a
  // fresh-looking snapshot timestamp over hours-old numbers.
  const ageSec = usage.fetchedAt > 0 ? snapshotAt - usage.fetchedAt : 0;
  if (ageSec > 300) {
    parts.push(`⚠️ Data collected ${Math.round(ageSec / 60)} min ago`);
  } else if (usage.stale) {
    parts.push("cached data");
  }
  return `${name} · ${parts.join(" · ")}`;
}

const WINDOW_LABELS: Record<BudgetWindowKey, string> = {
  fiveHour: "5h window",
  weekly: "weekly window",
};

/**
 * Tolerance for "runway truncated by the window reset": the guard's neutral
 * runway_seconds is reset-truncated, so when it lands within this many
 * seconds of the basis window's reset, the binding constraint is the refresh
 * itself, not depletion — annotate accordingly instead of implying the quota
 * runs out.
 */
const RESET_TRUNCATION_EPSILON_SEC = 60;

/** Round to minutes and omit the hour component for durations under an hour. */
export function formatDuration(seconds: number): string {
  const totalMinutes = Math.max(0, Math.round(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

/** Format an epoch as a Beijing-time wall clock (HH:MM). */
export function formatClockTime(epochSeconds: number): string {
  return formatBeijingClock(epochSeconds);
}

function formatWindowRate(label: string, rate: BurnRate | null): string | null {
  if (!rate) return null;
  if (!rate.confident) return `${label} sampling`;
  return `${label} ≈${rate.pctPerHour.toFixed(2)}%/h`;
}

/**
 * The runway display segment. All numbers are the guard's verbatim fields
 * (constraint #2: the bridge never recomputes) — this function only formats:
 *  - duration from runway_seconds;
 *  - end time from depleted_at_epoch (omitted when absent),
 *  - the reset-truncation note when runway_seconds ends at the basis
 *    window's reset (refresh un-blocks before depletion would).
 */
function formatRunwaySegment(
  runway: RunwayEstimate,
  basisWindow: AgentUsage["fiveHour"],
  snapshotAt: number,
): string {
  const truncatedByReset =
    basisWindow !== null &&
    basisWindow.resetEpoch > 0 &&
    snapshotAt + runway.seconds >= basisWindow.resetEpoch - RESET_TRUNCATION_EPSILON_SEC;

  const clock = runway.depletedAtEpoch ? formatClockTime(runway.depletedAtEpoch) : null;
  const notes = [
    clock ? `until ${clock}` : null,
    truncatedByReset ? "capped at reset" : null,
    `limited by the ${WINDOW_LABELS[runway.basis]}`,
  ].filter(Boolean);
  return `estimated time left ${formatDuration(runway.seconds)} (${notes.join(", ")})`;
}

/**
 * One burn-rate/runway line per agent (v3 P1, layered amendment). Returns
 * null when the agent has no rate data at all — legacy snapshots (and old
 * guard probes without the burn fields) render exactly as before.
 *
 * Claude guard annotation (Q7, honesty-first choice): the guard's
 * runway_seconds is the NEUTRAL "to 100%" estimate, but quota-guard
 * hard-stops the Claude process at its own hard line (default 99%) first.
 * Rather than scaling the number ourselves (a proportional fold assumes
 * linear burn AND breaks when the runway is reset-truncated — effectively a
 * recomputation, which constraint #2 forbids), we display the guard's number
 * untouched and state the caveat explicitly.
 */
function formatBurnRateLine(
  name: string,
  usage: AgentUsage | null,
  rates: AgentBurnRates,
  runway: RunwayEstimate | null,
  snapshotAt: number,
  guardHardPct: number | null,
): string | null {
  const parts = [
    formatWindowRate("5h", rates.fiveHour),
    formatWindowRate("weekly", rates.weekly),
  ].filter((part): part is string => part !== null);
  if (parts.length === 0 && !runway) return null;

  if (runway) {
    const basisWindow = usage ? usage[runway.basis] : null;
    parts.push(formatRunwaySegment(runway, basisWindow, snapshotAt));
  }
  if (guardHardPct !== null) {
    parts.push(
      `guard limit ${guardHardPct}% (Claude stops here even if the estimate assumes 100%)`,
    );
  }
  return `${name} burn rate · ${parts.join(" · ")}`;
}

/** Seconds in one 5h window — the rate-limit window length. */
const FIVE_HOUR_WINDOW_SEC = 5 * 3600;

/** Number of 5h windows before the weekly reset, independent of burn rate. */
function clockWindowsLeft(usage: AgentUsage | null, snapshotAt: number): number | null {
  const weekly = usage?.weekly;
  if (!weekly || weekly.resetEpoch <= snapshotAt) return null;
  return (weekly.resetEpoch - snapshotAt) / FIVE_HOUR_WINDOW_SEC;
}

/** Combine equal estimates. Keep single-agent data explicitly attributed. */
function formatWindowCounts(
  snapshot: BudgetSnapshot,
  count: typeof clockWindowsLeft,
  describe: (value: string) => string,
): string[] {
  const claude = count(snapshot.claude, snapshot.updatedAt)?.toFixed(1);
  const codex = count(snapshot.codex, snapshot.updatedAt)?.toFixed(1);
  if (claude !== undefined && claude === codex) return [describe(claude)];
  const lines: string[] = [];
  if (claude !== undefined) lines.push(`Claude · ${describe(claude)}`);
  if (codex !== undefined) lines.push(`Codex · ${describe(codex)}`);
  return lines;
}

/**
 * v3.2 (display-only): the binding dynamic pause line per agent and its headroom
 * to the agent's gateUtil. Present when the snapshot carries `dynamicPauseLine`
 * (always-on since v3.2) and at least one side has a numeric line. Never a
 * decision input — mirrors the decision layer's effectiveDynamicLine.
 */
function formatDynamicThreshold(snapshot: BudgetSnapshot): string | null {
  const lines = snapshot.dynamicPauseLine;
  if (!lines) return null;
  const parts: string[] = [];
  const entries: Array<[string, number | null, AgentUsage | null]> = [
    ["Claude", lines.claude, snapshot.claude],
    ["Codex", lines.codex, snapshot.codex],
  ];
  for (const [name, line, usage] of entries) {
    if (line === null) continue;
    const headroom = usage ? ` (usage ${usage.gateUtil}%, headroom ${(line - usage.gateUtil).toFixed(1)} pp)` : "";
    parts.push(`${name} ${line.toFixed(1)}%${headroom}`);
  }
  if (parts.length === 0) return null;
  return `Dynamic pause threshold · ${parts.join(" · ")}`;
}

export function renderBudgetSnapshot(
  snapshot: BudgetSnapshot,
  options: { guardHardPct?: number } = {},
): string {
  const guardHardPct = options.guardHardPct ?? resolveGuardHardHint();
  const lines: string[] = [];
  lines.push(`[Account budget] ${snapshot.phase} · Updated ${formatBeijing(snapshot.updatedAt)} (all times UTC+8)`);
  lines.push(formatAgent("Claude", snapshot.claude, snapshot.updatedAt));
  lines.push(formatAgent("Codex", snapshot.codex, snapshot.updatedAt));

  // v3 P1 (layered amendment): burn-rate / runway lines, present only when the
  // guard probe supplied the optional decision-grade fields. The guard-hardline
  // annotation applies to the CLAUDE side only — quota-guard supervises the
  // Claude process; Codex has no such bound.
  if (snapshot.burnRate) {
    const claudeLine = formatBurnRateLine(
      "Claude",
      snapshot.claude,
      snapshot.burnRate.claude,
      snapshot.runway?.claude ?? null,
      snapshot.updatedAt,
      guardHardPct,
    );
    if (claudeLine) lines.push(claudeLine);
    const codexLine = formatBurnRateLine(
      "Codex",
      snapshot.codex,
      snapshot.burnRate.codex,
      snapshot.runway?.codex ?? null,
      snapshot.updatedAt,
      null,
    );
    if (codexLine) lines.push(codexLine);
  }
  lines.push(...formatWindowCounts(snapshot, agentWeeklyFiveHourWindowsLeft,
    (value) => `Weekly quota covers ~${value} 5h windows at the current pace`));
  lines.push(...formatWindowCounts(snapshot, clockWindowsLeft,
    (value) => `Time to weekly reset ≈ ${value} 5h windows`));

  const threshold = formatDynamicThreshold(snapshot);
  if (threshold) lines.push(threshold);

  if (snapshot.claude && snapshot.codex) {
    const abs = Math.abs(snapshot.driftPct);
    if (abs > 0) {
      const heavier = snapshot.driftPct > 0 ? "Claude" : "Codex";
      const lighter = snapshot.driftPct > 0 ? "Codex" : "Claude";
      lines.push(`${heavier} usage is ${abs} percentage points above ${lighter}`);
    } else {
      lines.push("Usage is equal");
    }
  }

  if (snapshot.paused) {
    // Estimate only: an early weekly refresh resets both windows ahead of
    // schedule, so release always follows live probes, not this timestamp.
    const resume = snapshot.resumeAfterEpoch
      ? ` · Estimated recovery at ${formatBeijing(snapshot.resumeAfterEpoch)}. Live usage determines recovery. An early reset can end the pause sooner.`
      : "";
    const reason = snapshot.pauseReason ?? "Quota nearly exhausted";
    if (snapshot.pauseSide === "claude" && !snapshot.gateClosed) {
      lines.push(`Handoff to Codex (Claude quota low, gate open) · ${reason}${resume}`);
    } else if (snapshot.pauseSide === "codex") {
      lines.push(`Codex paused (gate closed, Claude can continue independent work) · ${reason}${resume}`);
    } else {
      lines.push(`Joint pause (gate closed) · ${reason}${resume}`);
    }
  } else if (snapshot.gateState === "admission-closed") {
    // Existing work can continue even when new tasks are blocked.
    lines.push("Running · Wrap-up mode (admission-closed). Codex accepts wrap-up and steering only. New tasks return budget_admission.");
  } else {
    lines.push("Running");
  }

  if (snapshot.parallelRecommended) {
    lines.push("There is capacity for parallel work if needed.");
  }
  if (snapshot.codexTier !== "full") {
    lines.push(`Codex tier ${snapshot.codexTier}`);
  }
  if (snapshot.claudeAdvice) {
    lines.push(`Claude advice · ${snapshot.claudeAdvice}`);
  }

  lines.push("Percentages reflect account-level usage across sessions sharing the subscription.");
  return lines.join("\n");
}

/** Rendered fallback when budget sensing is unavailable (probe missing or disabled). */
export const BUDGET_UNAVAILABLE_TEXT =
  "Budget data unavailable. The agent-quota-guard probe (~/.budget-guard/bin/budget-probe) is missing or budget tracking is disabled. Collaboration can continue.";
