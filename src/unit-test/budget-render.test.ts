import { describe, expect, test } from "bun:test";
import {
  renderBudgetSnapshot,
  resolveGuardHardHint,
  formatDuration,
  formatClockTime,
  BUDGET_UNAVAILABLE_TEXT,
} from "../budget/render";
import type { AgentUsage, BudgetSnapshot, BurnRate } from "../budget/types";

function usage(overrides: Partial<AgentUsage> = {}): AgentUsage {
  return {
    ok: true,
    stale: false,
    gateUtil: 42,
    warnUtil: 45,
    fiveHour: { util: 42, resetEpoch: 1_780_750_000 },
    weekly: { util: 19, resetEpoch: 1_781_193_812 },
    remaining: 58,
    rateLimitedUntil: 0,
    fetchedAt: 1_780_711_639,
    parsedVia: "id-match",
    ...overrides,
  };
}

function snapshot(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    phase: "normal",
    updatedAt: 1_780_711_700,
    claude: usage(),
    codex: usage({ gateUtil: 10, warnUtil: 14, fiveHour: { util: 10, resetEpoch: 1_780_699_485 } }),
    driftPct: 31,
    paused: false,
    gateClosed: false,
    pauseSide: null,
    pauseReason: null,
    resumeAfterEpoch: null,
    parallelRecommended: false,
    codexTier: "full",
    claudeAdvice: null,
    ...overrides,
  };
}

describe("renderBudgetSnapshot", () => {
  test("renders both agents with window percentages and gate/warn utils", () => {
    const text = renderBudgetSnapshot(snapshot());
    expect(text).toContain("Claude · 5h");
    expect(text).toContain("Codex · 5h");
    expect(text).toContain("5h 42%");
    expect(text).toContain("weekly 19%");
    expect(text).toContain("gate 42%");
    expect(text).toContain("warn 45%");
  });

  test("surfaces admission-closed (5h finishing protection) when not paused", () => {
    const text = renderBudgetSnapshot(snapshot({ gateState: "admission-closed", paused: false }));
    expect(text).toContain("Wrap-up mode (admission-closed)");
    expect(text).toContain("budget_admission");
  });

  test("plain 'Running' when gate is open or gateState is absent (back-compat)", () => {
    expect(renderBudgetSnapshot(snapshot({ gateState: "open" }))).toContain("Running");
    expect(renderBudgetSnapshot(snapshot({ gateState: "open" }))).not.toContain("Wrap-up mode");
    // Old snapshot without gateState → unchanged plain line.
    expect(renderBudgetSnapshot(snapshot())).toContain("Running");
    expect(renderBudgetSnapshot(snapshot())).not.toContain("Wrap-up mode");
  });

  test("renders the dynamic line with per-agent headroom", () => {
    const text = renderBudgetSnapshot(
      snapshot({ dynamicPauseLine: { claude: 93.4, codex: 95.6 } }),
    );
    expect(text).toContain("Dynamic pause threshold ·");
    expect(text).toContain("Claude 93.4%");
    expect(text).toContain("Codex 95.6%");
    // headroom = line - gateUtil (Claude 93.4-42=51.4, Codex 95.6-10=85.6)
    expect(text).toContain("headroom 51.4");
    expect(text).toContain("headroom 85.6");
  });

  test("omits the dynamic line when the snapshot carries no field (legacy daemon)", () => {
    expect(renderBudgetSnapshot(snapshot())).not.toContain("Dynamic pause threshold");
  });

  test("shows only the side that has a numeric dynamic line", () => {
    const text = renderBudgetSnapshot(
      snapshot({ dynamicPauseLine: { claude: null, codex: 95.6 } }),
    );
    expect(text).toContain("Codex 95.6%");
    expect(text).not.toContain("Claude 93");
  });

  test("shows drift direction with heavier side first", () => {
    const text = renderBudgetSnapshot(snapshot({ driftPct: 31 }));
    expect(text).toContain("Claude usage is 31 percentage points above Codex");

    const reversed = renderBudgetSnapshot(snapshot({ driftPct: -12 }));
    expect(reversed).toContain("Codex usage is 12 percentage points above Claude");
  });

  test("renders codex-side pause with gate-closed wording and live-probe caveat", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        phase: "paused",
        paused: true,
        gateClosed: true,
        pauseSide: "codex",
        pauseReason: "Codex 5h window reached 92%",
        resumeAfterEpoch: 1_780_750_000,
      }),
    );
    expect(text).toContain("Codex paused");
    expect(text).toContain("gate closed");
    expect(text).toContain("Codex 5h window reached 92%");
    // v2.4: early weekly refresh may release sooner — estimate is advisory.
    expect(text).toContain("Live usage determines recovery");
    expect(text).not.toContain("no earlier than");
    // Side-aware: the phase label must NOT claim a joint pause for one side.
    expect(text).not.toContain("Joint pause");
  });

  test("renders claude-side handoff with gate OPEN wording", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        phase: "paused",
        paused: true,
        gateClosed: false,
        pauseSide: "claude",
        pauseReason: "Claude 5h window reached 91%",
      }),
    );
    expect(text).toContain("Handoff to Codex");
    expect(text).toContain("gate open");
    expect(text).not.toContain("gate closed");
    expect(text).not.toContain("Joint pause");
  });

  test("renders joint pause for both sides", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        phase: "paused",
        paused: true,
        gateClosed: true,
        pauseSide: "both",
        pauseReason: "Both agents exceeded the threshold",
      }),
    );
    expect(text).toContain("Joint pause");
  });

  test("renders unknown side when one agent's probe is unavailable", () => {
    const text = renderBudgetSnapshot(snapshot({ codex: null }));
    expect(text).toContain("Codex unknown (probe unavailable)");
    // Drift line is suppressed when either side is unknown.
    expect(text).not.toContain("percentage points");
  });

  test("annotates rate-limited and stale usage", () => {
    const text = renderBudgetSnapshot(
      snapshot({ claude: usage({ rateLimitedUntil: 1_780_712_000, stale: true }) }),
    );
    expect(text).toContain("rate-limited until");
    expect(text).toContain("cached data");
  });

  test("marks positional quota parsing as heuristic", () => {
    const text = renderBudgetSnapshot(snapshot({ claude: usage({ parsedVia: "positional" }) }));
    expect(text).toContain("⚠️");
    expect(text).toContain("identified by position");
  });

  test("shows parallel recommendation and non-full codex tier", () => {
    const text = renderBudgetSnapshot(
      snapshot({ phase: "parallel", parallelRecommended: true, codexTier: "eco" }),
    );
    expect(text).toContain("capacity for parallel work if needed");
    expect(text).toContain("Codex tier eco");
  });

  test("always carries the account-level disclaimer", () => {
    expect(renderBudgetSnapshot(snapshot())).toContain("account-level usage");
  });

  test("unavailable text mentions the probe path", () => {
    expect(BUDGET_UNAVAILABLE_TEXT).toContain("budget-probe");
  });
});

describe("renderBudgetSnapshot — claudeAdvice", () => {
  test("shows the Claude tiering advice when present", () => {
    const text = renderBudgetSnapshot(
      snapshot({ claudeAdvice: "Use Haiku for mechanical tasks and Sonnet for regular work" }),
    );
    expect(text).toContain("Claude advice ·");
    expect(text).toContain("Haiku");
  });

  test("omits the advice line when null", () => {
    expect(renderBudgetSnapshot(snapshot({ claudeAdvice: null }))).not.toContain("Claude advice ·");
  });
});

describe("formatDuration rounds to minutes and omits zero hours", () => {
  test("boundaries", () => {
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(29)).toBe("0m"); // rounds down
    expect(formatDuration(90)).toBe("2m"); // rounds up
    expect(formatDuration(59 * 60)).toBe("59m");
    expect(formatDuration(3599)).toBe("1h 0m"); // rounding carries into the hour
    expect(formatDuration(3600)).toBe("1h 0m");
    expect(formatDuration(9000)).toBe("2h 30m");
    expect(formatDuration(-5)).toBe("0m"); // defensive clamp
  });
});

describe("formatClockTime (Beijing time HH:MM)", () => {
  test("formats a Beijing wall-clock time with zero padding", () => {
    // Construct the epoch from UTC so the test is TZ-agnostic; +8h = Beijing.
    // 2026-06-11 00:05 UTC = 2026-06-11 08:05 Beijing time.
    const epoch = Math.floor(Date.UTC(2026, 5, 11, 0, 5) / 1000);
    expect(formatClockTime(epoch)).toBe("08:05");
  });

  test("crosses midnight into the next Beijing day", () => {
    // 2026-06-11 16:07 UTC = 2026-06-12 00:07 Beijing time.
    const epoch = Math.floor(Date.UTC(2026, 5, 11, 16, 7) / 1000);
    expect(formatClockTime(epoch)).toBe("00:07");
  });
});

describe("renderBudgetSnapshot — burn rate & runway (v3 P1, layered amendment)", () => {
  const NOW = 1_780_711_700; // == snapshot().updatedAt
  const NO_RATES = { fiveHour: null, weekly: null };

  function burnRate(overrides: Partial<BurnRate> = {}): BurnRate {
    return { pctPerHour: 1.2, confident: true, ...overrides };
  }

  test("legacy snapshot without the optional fields renders no burn-rate lines", () => {
    const text = renderBudgetSnapshot(snapshot());
    expect(text).not.toContain("burn rate");
    expect(text).not.toContain("estimated time left");
    expect(text).not.toContain("guard limit");
  });

  test("confident rates render per-window rate, duration + local clock + basis, and the Claude guard annotation", () => {
    // 3.2h = 11520s; depletion well before the weekly reset → no truncation note.
    const depletedAt = NOW + 11_520;
    const snap = snapshot({
      burnRate: {
        claude: { fiveHour: burnRate(), weekly: burnRate({ pctPerHour: 0.8 }) },
        codex: NO_RATES,
      },
      runway: {
        claude: { seconds: 11_520, basis: "weekly", depletedAtEpoch: depletedAt },
        codex: null,
      },
    });
    const text = renderBudgetSnapshot(snap);
    expect(text).toContain("Claude burn rate · 5h ≈1.20%/h · weekly ≈0.80%/h");
    expect(text).toContain(
      `estimated time left 3h 12m (until ${formatClockTime(depletedAt)}, limited by the weekly window)`,
    );
    // Honesty-first Q7 wording: the number is the guard's NEUTRAL runway,
    // never rescaled by the bridge (constraint #2) — the caveat is textual.
    expect(text).toContain("guard limit 99% (Claude stops here even if the estimate assumes 100%)");
    expect(text).not.toContain("capped at reset");
  });

  test("runway ending at the basis window reset gets the truncation note", () => {
    // usage(): claude fiveHour resetEpoch 1_780_750_000 → 38300s after NOW.
    const resetEpoch = 1_780_750_000;
    const seconds = resetEpoch - NOW; // exactly reset-truncated
    const snap = snapshot({
      burnRate: { claude: { fiveHour: burnRate(), weekly: null }, codex: NO_RATES },
      runway: {
        claude: { seconds, basis: "fiveHour", depletedAtEpoch: resetEpoch },
        codex: null,
      },
    });
    const text = renderBudgetSnapshot(snap);
    expect(text).toContain(`until ${formatClockTime(resetEpoch)}, capped at reset, limited by the 5h window`);
  });

  test("runway without depleted_at_epoch omits the clock part (consume-only, no fabrication)", () => {
    const snap = snapshot({
      burnRate: { claude: { fiveHour: burnRate(), weekly: null }, codex: NO_RATES },
      runway: {
        claude: { seconds: 1800, basis: "fiveHour", depletedAtEpoch: null },
        codex: null,
      },
    });
    const text = renderBudgetSnapshot(snap);
    expect(text).toContain("estimated time left 30m (limited by the 5h window)");
    expect(text).not.toContain("until ");
  });

  test("Codex line renders runway but never the guard-hardline annotation", () => {
    const depletedAt = NOW + 23_400; // 6.5h
    const snap = snapshot({
      burnRate: {
        claude: NO_RATES,
        codex: { fiveHour: burnRate({ pctPerHour: 2.1 }), weekly: null },
      },
      runway: {
        claude: null,
        codex: { seconds: 23_400, basis: "fiveHour", depletedAtEpoch: depletedAt },
      },
    });
    const text = renderBudgetSnapshot(snap);
    const codexLine = text.split("\n").find((line) => line.startsWith("Codex burn rate"));
    expect(codexLine).toBeDefined();
    expect(codexLine!).toContain("estimated time left 6h 30m");
    expect(codexLine!).not.toContain("guard limit");
    // Claude has no data → no Claude burn-rate line, hence no guard annotation at all.
    expect(text).not.toContain("guard limit");
  });

  test("non-confident window renders sampling instead of a rate, and no runway", () => {
    const snap = snapshot({
      burnRate: {
        claude: { fiveHour: burnRate({ confident: false }), weekly: null },
        codex: NO_RATES,
      },
      runway: { claude: null, codex: null },
    });
    const text = renderBudgetSnapshot(snap);
    expect(text).toContain("5h sampling");
    expect(text).not.toContain("estimated time left");
  });

  test("renders guard-provided weekly five-hour window count when present", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        claude: usage({
          weekly: {
            util: 19,
            resetEpoch: 1_781_193_812,
            burnConfident: true,
            runwaySeconds: 43_200,
            fiveHourWindowsLeft: 2.4,
          },
        }),
      }),
    );
    expect(text).toContain("Claude · Weekly quota covers ~2.4 5h windows at the current pace");
    expect(text).not.toContain("Codex · Weekly quota covers");
  });

  test("renders clock-windows (5h windows that physically fit before the weekly reset)", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        // weekly resets 2.5 × 5h after the snapshot's updatedAt → 2.5 clock-windows
        claude: usage({ weekly: { util: 19, resetEpoch: 1_780_711_700 + Math.round(2.5 * 5 * 3600) } }),
      }),
    );
    expect(text).toContain("Claude · Time to weekly reset ≈ 2.5 5h windows");
    expect(text).toContain("Codex · Time to weekly reset ≈ 26.8 5h windows");
  });

  test("combines matching estimates into one line", () => {
    const text = renderBudgetSnapshot(snapshot());
    const estimates = text.split("\n").filter((line) => line.includes("Time to weekly reset"));
    expect(estimates).toEqual(["Time to weekly reset ≈ 26.8 5h windows"]);
  });

  test("omits clock-windows when both sides' weekly reset is already past", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        claude: usage({ weekly: { util: 19, resetEpoch: 1_780_711_700 - 100 } }),
        codex: usage({ weekly: { util: 10, resetEpoch: 1_780_711_700 - 100 } }),
      }),
    );
    expect(text).not.toContain("Time to weekly reset");
  });

  test("omits weekly five-hour window count when the guard field is absent", () => {
    const text = renderBudgetSnapshot(snapshot());
    expect(text).not.toContain("Weekly quota covers");
  });

  test("omits weekly five-hour window count when the weekly runway is absent", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        claude: usage({
          weekly: {
            util: 19,
            resetEpoch: 1_781_193_812,
            burnConfident: true,
            fiveHourWindowsLeft: 2.4,
          },
        }),
      }),
    );
    expect(text).not.toContain("Weekly quota covers");
  });

  test("omits weekly five-hour window count from stale cached data", () => {
    const text = renderBudgetSnapshot(
      snapshot({
        claude: usage({
          stale: true,
          weekly: {
            util: 19,
            resetEpoch: NOW + 3600,
            burnConfident: true,
            runwaySeconds: 1800,
            fiveHourWindowsLeft: 3.1,
          },
        }),
        burnRate: {
          claude: { fiveHour: null, weekly: burnRate() },
          codex: NO_RATES,
        },
        runway: { claude: null, codex: null },
      }),
    );
    expect(text).toContain("cached data");
    expect(text).not.toContain("estimated time left");
    expect(text).not.toContain("Weekly quota covers");
  });
});

describe("resolveGuardHardHint", () => {
  test("defaults to 99 (v3.2 quota-guard BUDGET_HARD default)", () => {
    expect(resolveGuardHardHint({})).toBe(99);
  });

  test("AGENTBRIDGE_GUARD_HARD_HINT overrides the display value", () => {
    expect(resolveGuardHardHint({ AGENTBRIDGE_GUARD_HARD_HINT: "85" })).toBe(85);
  });

  test("invalid or out-of-range hints fall back to 99", () => {
    expect(resolveGuardHardHint({ AGENTBRIDGE_GUARD_HARD_HINT: "abc" })).toBe(99);
    expect(resolveGuardHardHint({ AGENTBRIDGE_GUARD_HARD_HINT: "150" })).toBe(99);
    expect(resolveGuardHardHint({ AGENTBRIDGE_GUARD_HARD_HINT: "0" })).toBe(99);
    expect(resolveGuardHardHint({ AGENTBRIDGE_GUARD_HARD_HINT: "" })).toBe(99);
  });
});
