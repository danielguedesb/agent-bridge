import { cliInvocationName } from "./cli-invocation";
import { computeBaseDir, findPair } from "./pair-resolver";

/**
 * Render a user-facing command suggestion scoped to the current pair.
 *
 * The leading binary name echoes whichever name the user invoked the CLI as
 * (`abg` or `agentbridge`), via `cliInvocationName()` — see cli-invocation.ts.
 *
 * In multi-pair mode the resolver sets `AGENTBRIDGE_PAIR_ID`, and that env is
 * inherited by the daemon, the plugin MCP server (bridge), and the codex
 * wrapper. User-facing hints ("start Codex with…", "restart with…", "run kill
 * to reset") MUST carry `--pair <id>` in that mode — otherwise a user following
 * the hint in a named-pair session would connect to a different (cwd-derived)
 * pair, or run a bare kill that stops ALL pairs.
 *
 * In legacy/manual single-pair mode `AGENTBRIDGE_PAIR_ID` is unset, so the bare
 * command is returned (unchanged behaviour).
 *
 * @param cmd the subcommand + its own args, e.g. "codex" or "claude --resume".
 * @param name the resolved invocation name; defaults to cliInvocationName().
 *             Passed explicitly only in tests (the test runner's argv[1] is a
 *             test path, so the live default would always be the fallback).
 */
export function pairScopedCommand(cmd: string, name: string = cliInvocationName()): string {
  const pairId = process.env.AGENTBRIDGE_PAIR_ID;
  if (!pairId) return `${name} ${cmd}`;
  // A live process can predate a rename. Its inherited name might now
  // belong to a different team, so prefer the current registry entry.
  let selector = process.env.AGENTBRIDGE_PAIR_NAME || pairId;
  try {
    selector = findPair(computeBaseDir(), pairId)?.name || selector;
  } catch { /* A missing or unreadable registry must not break notifications. */ }
  // `--pair <name>` goes BEFORE the subcommand (the supported position).
  return `${name} --pair ${selector} ${cmd}`;
}
