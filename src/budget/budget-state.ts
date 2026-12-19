import { AGENT_LABEL, pct, usageLine } from "./format-usage";
import { matchingGateReset } from "./budget-gate";
import { BEIJING_TZ_LABEL, formatBeijing } from "./format-time";
import {
  agentShouldAdmitClose,
  agentShouldPause,
  dynamicWindowVerdict,
  isDecisionGrade,
  resumeBlockingEpochFor,
} from "./budget-decision";
import type {
  AgentName,
  AgentUsage,
  BudgetConfig,
  BudgetState,
  CodexTier,
  RunwayEstimate,
} from "./types";

/**
 * Per-agent runway passed INTO computeBudgetState (v3 P4). The coordinator
 * computes these from the guard probe (burn-view `agentRunway`) and injects them
 * here, so budget-state never imports burn-view — which would close an import
 * cycle (burn-view → budget-state for isDecisionGrade). Both null on legacy
 * callers / no burn data → the balance criterion falls back to warnUtil drift.
 */
export interface RunwayInput {
  claude: RunwayEstimate | null;
  codex: RunwayEstimate | null;
}

const NO_RUNWAY: RunwayInput = { claude: null, codex: null };

/**
 * Minimum projected waste (targetUtil − projectedAtReset, in percent) before the
 * underutilization advice fires. A window projected at 97.5 vs a 98 target is
 * barely underutilizing and not worth a nag; only flag a materially idle account.
 */
const UNDERUTILIZATION_MIN_WASTE_PCT = 10;

// isDecisionGrade moved to budget-decision.ts (the strategy-aware decision
// module needs it too); re-export keeps existing importers (budget-fingerprint,
// burn-view) working unchanged.
export { isDecisionGrade } from "./budget-decision";

interface PauseTrigger {
  agent: AgentName;
  reason: string;
}

// R5 v1 Codex tier bands use warnUtil, not gateUtil: model/effort economy is a
// soft-cost control, while gateUtil remains reserved for R4 hard pause gating.
const CODEX_BALANCED_WARN_UTIL = 60;
const CODEX_ECO_WARN_UTIL = 80;
const CLAUDE_ADVICE_WARN_UTIL = 80;

function usageSummary(name: AgentName, usage: AgentUsage | null): string {
  const summary = usageLine(name, usage);
  if (!usage) return summary;
  return `${summary} 5h reset=${formatBeijing(usage.fiveHour?.resetEpoch)} (${BEIJING_TZ_LABEL})`;
}

function resumeAfterEpoch(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  cfg: BudgetConfig,
  now: number,
): number | null {
  const epochs = [
    resumeBlockingEpochFor(claude, cfg, now),
    resumeBlockingEpochFor(codex, cfg, now),
  ].filter((epoch) => epoch > 0);
  if (epochs.length === 0) return null;
  return Math.max(...epochs);
}

/**
 * Pause-entry trigger for one agent. Delegates the whole decision (per-window
 * dynamic line, with the gateUtil fallback when burn data is absent) to the
 * single source of truth in budget-decision.ts, so the rendered state here can
 * never diverge from the coordinator's gating in budget-fingerprint.ts.
 */
function pauseTrigger(agent: AgentName, usage: AgentUsage | null, cfg: BudgetConfig, now: number): PauseTrigger | null {
  const decision = agentShouldPause(agent, usage, cfg, now);
  if (!decision.pause) return null;
  return { agent, reason: decision.reason };
}

function driftFor(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  cfg: BudgetConfig,
): BudgetState["drift"] {
  if (!claude || !codex) return { pct: 0, heavier: null, lighter: null };
  const drift = Math.round((claude.warnUtil - codex.warnUtil) * 10) / 10;
  if (Math.abs(drift) <= cfg.syncDriftPct) {
    return { pct: drift, heavier: null, lighter: null };
  }
  return {
    pct: drift,
    heavier: drift > 0 ? "claude" : "codex",
    lighter: drift > 0 ? "codex" : "claude",
  };
}

/**
 * v3 P4 (§3.4) runway-difference balance criterion. Returns the heavier/lighter
 * pair ONLY when both gates trip: the shorter/longer ratio is below
 * `minRunwayRatio` AND the absolute gap is at least `minRunwayGapHours`. The
 * shorter-runway side is `heavier` (route work AWAY from it). `null` means
 * balanced enough — no balance directive. Pure runway arithmetic; the guard's
 * `seconds` are passed through verbatim (§3.3 #2: no burn-rate recomputation).
 *
 * Today's live case (Codex util high but near reset → runway truncated to ~6.5h,
 * Claude ~9h) lands inside [50%, 2h] tolerance → balanced → NOT flagged, which
 * is the whole point of moving off warnUtil.
 */
function runwayBalance(
  claudeRunway: RunwayEstimate,
  codexRunway: RunwayEstimate,
  cfg: BudgetConfig,
): { heavier: AgentName; lighter: AgentName } | null {
  const ch = claudeRunway.seconds / 3600;
  const xh = codexRunway.seconds / 3600;
  const lo = Math.min(ch, xh);
  const hi = Math.max(ch, xh);
  // hi <= 0 (both depleted) is not an imbalance the balance lever can fix; the
  // pause/gate layer owns that. Treat as balanced to avoid a divide-by-zero.
  const ratioPct = hi <= 0 ? 100 : Math.round((100 * lo) / hi);
  const gapHours = Math.abs(ch - xh);
  if (ratioPct < cfg.allocation.minRunwayRatio && gapHours >= cfg.allocation.minRunwayGapHours) {
    const shorter: AgentName = ch < xh ? "claude" : "codex";
    return { heavier: shorter, lighter: shorter === "claude" ? "codex" : "claude" };
  }
  return null;
}

/** How the balance heavier/lighter pair was chosen — drives the directive text. */
type AllocationBasis = "warn" | "runway";

/**
 * The balance routing decision. `drift.pct` is ALWAYS the warnUtil diff (stable
 * display contract for `snapshot.driftPct` and the drift readout); only
 * heavier/lighter switch to the runway criterion when BOTH sides have a
 * confident runway. Otherwise it is exactly the legacy `driftFor` (§3.4 #2/#3).
 */
function allocationDrift(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  runway: RunwayInput,
  cfg: BudgetConfig,
): { drift: BudgetState["drift"]; basis: AllocationBasis } {
  const warnDrift = driftFor(claude, codex, cfg);
  if (!claude || !codex || !runway.claude || !runway.codex) {
    return { drift: warnDrift, basis: "warn" };
  }
  const balance = runwayBalance(runway.claude, runway.codex, cfg);
  return {
    drift: {
      pct: warnDrift.pct,
      heavier: balance?.heavier ?? null,
      lighter: balance?.lighter ?? null,
    },
    basis: "runway",
  };
}

/** Format a duration in seconds as `~X.Xh` for the runway balance directive. */
function runwayHoursText(runway: RunwayEstimate | null): string {
  if (!runway) return "unknown";
  return `~${(runway.seconds / 3600).toFixed(1)}h`;
}

/**
 * v3 P4 (§3.4) underutilization signal: the account will not use its WEEKLY
 * quota before reset (the weekly window's `will-not-fill` verdict), with at
 * least `UNDERUTILIZATION_MIN_WASTE_PCT` of headroom going to waste. Picks the
 * side wasting the most. 5h underutilization is intentionally NOT a driver
 * (Q3 consensus: display-only). Advisory-only; never gates.
 */
function underutilizationState(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  cfg: BudgetConfig,
  now: number,
): BudgetState["underutilization"] {
  let top: { agent: AgentName; projected: number; waste: number; resetEpoch: number } | null = null;
  for (const [agent, usage] of [["claude", claude], ["codex", codex]] as const) {
    const weekly = usage?.weekly;
    if (!weekly) continue;
    const verdict = dynamicWindowVerdict(weekly, cfg, now);
    if (verdict.kind !== "will-not-fill") continue;
    // Round to 1 decimal before the threshold compare so a projected-at-reset
    // float error (util + rate×tH) cannot drop a genuine 10.0% waste to
    // 9.9999…% and silently skip the boundary case (display-only, never gates).
    const waste = Math.round((cfg.maximize.targetUtil - verdict.projectedAtReset) * 10) / 10;
    if (waste < UNDERUTILIZATION_MIN_WASTE_PCT) continue;
    if (top === null || waste > top.waste) {
      top = { agent, projected: verdict.projectedAtReset, waste, resetEpoch: weekly.resetEpoch };
    }
  }
  if (top === null) return { recommended: false, reason: null };
  const hoursToReset = Math.max(0, (top.resetEpoch - now) / 3600);
  const reason = [
    "[Account budget] Weekly quota is underutilized. Delegate only when it improves the outcome.",
    `At this pace ${AGENT_LABEL[top.agent]} will use ~${pct(top.projected)} by the weekly reset in ` +
      `~${hoursToReset.toFixed(1)}h. That leaves ${pct(top.waste)} headroom below the configured target.`,
  ].join("\n");
  return { recommended: true, reason };
}

export function renderBudgetInterventionDirective(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  side: AgentName | "both",
  reason: string,
  resumeEpoch: number | null,
  cfg: BudgetConfig,
): string {
  const target = side === "both" ? "Claude and Codex" : AGENT_LABEL[side];
  const guidance = {
    claude: [
      "Claude is low on quota. Hand off immediately.",
      "Send Codex one reply with the remaining tasks, context, output locations and acceptance criteria. " +
        "In that reply, ask Codex to do as much as possible in one turn, checkpoint any unfinished work " +
        "and expect no reply from Claude during the pause. Stop after sending the handoff.",
    ],
    codex: [
      "Codex is low on quota. Pause delegation.",
      "Claude can continue independent work. Write a checkpoint recording where delegation stopped.",
    ],
    both: [
      "Both agents are low on quota. Joint pause in effect.",
      "Finish the current step, write a checkpoint and stop delegating. Wait for recovery before retrying replies to Codex.",
    ],
  } as const;
  const [notice, action] = guidance[side];
  return [
    `[Account budget] ${notice}`,
    `${target} triggered the pause. ${reason}`,
    `${usageSummary("claude", claude)} · ${usageSummary("codex", codex)}`,
    `Resume once each affected window has reset or fallen below the dynamic pause threshold − ${pct(cfg.maximize.resumeHysteresisPct)} and no rate limit is active. ` +
      "Fallback thresholds apply while the probe is sampling burn rates.",
    `Estimated recovery at ${formatBeijing(resumeEpoch)} (${BEIJING_TZ_LABEL}). Live usage determines recovery. An early reset can end the pause sooner.`,
    action,
  ].join("\n");
}

/**
 * v3 P3 (§3.2): the `admission-closed` directive to Claude — the Codex-side
 * finishing-protection notice. Emitted (turnPhase-aware: only when Codex is not
 * mid-turn) when the admission lane closes the codex/both side. Tells Claude the
 * daemon will now decline NEW Codex turns (`budget_admission`) while still
 * accepting wrap-up replies, so Claude routes toward winding the collaboration
 * down rather than starting new Codex work. Pure render; the emission/dedup and
 * the daemon gate live in the coordinator and daemon respectively. `side` is
 * always "codex" or "both" here (the daemon gate is codex-scoped — Claude
 * self-governs its own line via the always-on budget prompt).
 */
export function renderBudgetAdmissionDirective(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  side: AgentName | "both",
  reason: string,
  resetEpoch: number | null,
  cfg: BudgetConfig,
): string {
  const target = side === "both" ? "Both agents" : "Codex";
  return [
    `[Account budget] ${target} in wrap-up mode (admission-closed).`,
    reason,
    `${usageSummary("claude", claude)} · ${usageSummary("codex", codex)}`,
    `New Codex tasks are blocked (budget_admission). Use reply with wrap_up=true to reach a checkpoint ` +
      `(up to ${cfg.maximize.wrapUpQuota} replies per window). Steering remains available.`,
    `Window resets around ${formatBeijing(resetEpoch)} (${BEIJING_TZ_LABEL}). Live usage determines recovery. An early reset can reopen the gate sooner.`,
    "Finish the current collaboration and write a checkpoint. Claude can continue independent work.",
  ].join("\n");
}

function balanceDirective(
  claude: AgentUsage,
  codex: AgentUsage,
  drift: BudgetState["drift"],
  basis: AllocationBasis,
  runway: RunwayInput,
): string {
  const heavier = drift.heavier ? AGENT_LABEL[drift.heavier] : "unknown";
  const lighter = drift.lighter ? AGENT_LABEL[drift.lighter] : "unknown";
  if (basis === "runway") {
    return [
      "[Account budget] Rebalance work based on remaining work time.",
      `${usageSummary("claude", claude)} · ${usageSummary("codex", codex)}`,
      `At the current pace Claude has ${runwayHoursText(runway.claude)} left and Codex has ${runwayHoursText(runway.codex)}. ` +
        `${heavier} has less time left. Assign new independent tasks to ${lighter} first.`,
    ].join("\n");
  }
  return [
    "[Account budget] Detected a usage imbalance.",
    `${usageSummary("claude", claude)} · ${usageSummary("codex", codex)}`,
    `${heavier} is ${Math.abs(drift.pct)} percentage points above ${lighter}. Assign new independent tasks to ${lighter} until warnUtil converges.`,
  ].join("\n");
}

// Tier/advice are decision OUTPUTS (they queue turn overrides and inject
// advice), so they require decision-grade data exactly like pause/advice
// directives — a degraded display-only record (stale cache, unknown-reset
// window, see agent-bridge#103) must not flip the Codex tier. Non-decision-
// grade falls back to the same outputs a probe miss produces.
function codexTierFor(codex: AgentUsage | null, now: number): CodexTier {
  if (!codex || !isDecisionGrade(codex, now)) return "full";
  if (codex.warnUtil >= CODEX_ECO_WARN_UTIL) return "eco";
  if (codex.warnUtil >= CODEX_BALANCED_WARN_UTIL) return "balanced";
  return "full";
}

function claudeAdviceFor(claude: AgentUsage | null, now: number): string | null {
  if (!claude || !isDecisionGrade(claude, now)) return null;
  if (claude.warnUtil < CLAUDE_ADVICE_WARN_UTIL) return null;
  return `Claude warnUtil is high (${pct(claude.warnUtil)}). Use haiku or sonnet subagents for independent tasks and keep difficult work in this session.`;
}

export function computeBudgetState(
  claude: AgentUsage | null,
  codex: AgentUsage | null,
  cfg: BudgetConfig,
  now: number,
  runway: RunwayInput = NO_RUNWAY,
): BudgetState {
  const triggers = [
    pauseTrigger("claude", claude, cfg, now),
    pauseTrigger("codex", codex, cfg, now),
  ].filter((trigger): trigger is PauseTrigger => trigger !== null);
  const paused = triggers.length > 0;
  const { drift, basis } = allocationDrift(claude, codex, runway, cfg);
  // v3 P4: the parallel directive is retired; underutilization advice replaces
  // it. The field is kept (always false) so snapshot.parallelRecommended has a
  // source for back-compat consumers.
  const parallel = { recommended: false, reason: null };
  // §3.4 invariant 6: balance / underutilization advice fires only when the gate
  // is OPEN and NEITHER side is rate-limited. (The coordinator's phantom-hold
  // already suppresses advise on non-decision-grade data; this adds the
  // non-rate-limited guard and keeps the rendered phase honest — never advise
  // toward an account whose probes are being rate-limited.) `drift` is still
  // computed regardless so snapshot.driftPct stays the raw warnUtil readout.
  const adviceEligible =
    !paused &&
    claude !== null &&
    codex !== null &&
    claude.rateLimitedUntil <= now &&
    codex.rateLimitedUntil <= now &&
    // H1: enforce "decision-grade(fresh)" LOCALLY too. The coordinator's
    // classifyPoll phantom-hold already gates EMISSION on decision-grade, so
    // this is not a send-path fix — it keeps the rendered snapshot.phase honest
    // (no balance/underutilized label on stale data via get_budget / abg budget).
    isDecisionGrade(claude, now) &&
    isDecisionGrade(codex, now) &&
    // v3 P3 (M3b): the routing advice (balance / underutilization) moves work
    // DENSITY between the two sides; it is meaningless — and directly
    // contradictory — while EITHER side is in admission-closed finishing
    // protection (the daemon gate would reject new turns the advice routes
    // toward that side). Suppress at the source so snapshot.phase stays honest
    // AND classifyPoll never produces an advise effect whose fingerprint would
    // otherwise get advanced-but-suppressed. Uses the raw predicate (the
    // hysteresis lives in the coordinator); the coordinator additionally hard-
    // gates the advise EMISSION on gateState()==="open" to cover the exit band.
    !agentShouldAdmitClose("claude", claude, cfg, now).admitClose &&
    !agentShouldAdmitClose("codex", codex, cfg, now).admitClose;
  const balanceActive = adviceEligible && drift.heavier !== null && drift.lighter !== null;
  // Compute underutilization only when it could actually become the phase (not
  // paused, advice-eligible, and balance has not already claimed the advise
  // slot) — keeps BudgetState internally consistent: no stale underutilization
  // flag while phase is balance/paused.
  const underutilization =
    adviceEligible && !balanceActive
      ? underutilizationState(claude, codex, cfg, now)
      : { recommended: false, reason: null };
  const resetEpochs = {
    claude: matchingGateReset(claude),
    codex: matchingGateReset(codex),
  };
  const filteredResumeAfterEpoch = paused ? resumeAfterEpoch(claude, codex, cfg, now) : null;

  let phase: BudgetState["phase"] = "normal";
  if (paused) phase = "paused";
  else if (balanceActive) phase = "balance";
  else if (underutilization.recommended) phase = "underutilized";

  const pauseSide = !paused
    ? null
    : triggers.length > 1
      ? "both"
      : triggers[0].agent;

  const pauseReason = triggers.map((trigger) => trigger.reason).join(" · ");
  let directiveToClaude: string | null = null;
  if (phase === "paused") {
    directiveToClaude = renderBudgetInterventionDirective(
      claude,
      codex,
      pauseSide ?? "both",
      pauseReason,
      filteredResumeAfterEpoch,
      cfg,
    );
  } else if (phase === "balance" && claude && codex) {
    directiveToClaude = balanceDirective(claude, codex, drift, basis, runway);
  } else if (phase === "underutilized") {
    directiveToClaude = underutilization.reason;
  }

  return {
    phase,
    now,
    perAgent: { claude, codex },
    drift,
    pause: {
      active: paused,
      side: pauseSide,
      reason: paused ? pauseReason : null,
      resumeBelow: cfg.resumeBelow,
      resumeAfterEpoch: filteredResumeAfterEpoch,
      resetEpochs,
    },
    parallel,
    underutilization,
    effort: { claudeAdvice: claudeAdviceFor(claude, now), codexTier: codexTierFor(codex, now) },
    directiveToClaude,
  };
}
