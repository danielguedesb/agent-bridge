/** Keep budget timestamps consistent across hosts, including the CLI and MCP tools. */

const BEIJING_TZ = "Asia/Shanghai";

/** Short label callers can append once per surface to disambiguate. */
export const BEIJING_TZ_LABEL = "Beijing time";

function parts(
  epochSeconds: number,
  options: Intl.DateTimeFormatOptions,
): Record<string, string> {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: BEIJING_TZ,
    hour12: false,
    ...options,
  });
  const out: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(epochSeconds * 1000))) {
    out[part.type] = part.value;
  }
  return out;
}

/**
 * Format an epoch (seconds) as `YYYY-MM-DD HH:MM` in Beijing time. Returns
 * `unknown` for missing/invalid input. No timezone suffix — callers add the
 * `Beijing time` label once per surface so repeated timestamps stay readable.
 */
export function formatBeijing(epochSeconds: number | null | undefined): string {
  if (!epochSeconds || epochSeconds <= 0) return "unknown";
  const d = new Date(epochSeconds * 1000);
  if (Number.isNaN(d.getTime())) return "unknown";
  const p = parts(epochSeconds, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  // en-CA yields ISO-ish `2026-06-18` for the date part; recompose explicitly.
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Format an epoch (seconds) as a Beijing-time wall clock `HH:MM`. */
export function formatBeijingClock(epochSeconds: number | null | undefined): string {
  if (!epochSeconds || epochSeconds <= 0) return "unknown";
  const d = new Date(epochSeconds * 1000);
  if (Number.isNaN(d.getTime())) return "unknown";
  const p = parts(epochSeconds, { hour: "2-digit", minute: "2-digit" });
  return `${p.hour}:${p.minute}`;
}
