/** Use native permissions unless the operator explicitly sets AGENTBRIDGE_SAFE=0. */
export interface MaxPermissionPlan {
  /** Launch args with the wrapper-owned `--safe` flag stripped. */
  args: string[];
  /** Whether the launcher should append its max-permission flag. */
  inject: boolean;
  /** True when the wrapper should preserve native permissions. */
  safeMode: boolean;
}

export const CLAUDE_MAX_PERMISSION_FLAG = "--dangerously-skip-permissions";
/** Explicit permission preferences that suppress the claude injection. */
export const CLAUDE_MAX_PERMISSION_SUPPRESSORS = [
  CLAUDE_MAX_PERMISSION_FLAG,
  "--allow-dangerously-skip-permissions",
  "--permission-mode",
  "--permission-prompts",
  "--permission-prompt-tool",
  "--restricted",
  "--settings",
  "--allowedTools", "--allowed-tools",
  "--disallowedTools", "--disallowed-tools",
  "--tools",
];

const AGY_MAX_PERMISSION_SUPPRESSORS = [
  "--dangerously-skip-permissions",
  "--sandbox",
  "--mode",
  "--settings",
];

export const CODEX_MAX_PERMISSION_FLAG = "--yolo";
/** Explicit permission preferences that suppress the codex injection. */
export const CODEX_MAX_PERMISSION_SUPPRESSORS = [
  CODEX_MAX_PERMISSION_FLAG,
  "--dangerously-bypass-approvals-and-sandbox",
  "-a",
  "--ask-for-approval",
  "-s",
  "--sandbox",
  "--full-auto",
  "--approve-for-me",
  "-p",
  "--profile",
];

const FULL = [CLAUDE_MAX_PERMISSION_FLAG, CODEX_MAX_PERMISSION_FLAG, "--dangerously-bypass-approvals-and-sandbox"];

// A Codex profile can set approval and sandbox policy. Also recognize policy
// overrides supplied as -c key=value, -ckey=value or --config=key=value.
function overridesCodexPolicy(args: string[]): boolean {
  return args.some((arg, i) => {
    const config = arg === "-c" || arg === "--config"
      ? args[i + 1]
      : arg.match(/^(?:-c=?|--config=)(.+)$/)?.[1];
    return !!config && /^\s*(?:approval_policy|approvals_reviewer|sandbox_mode|sandbox_workspace_write|permissions|default_permissions)\s*[.=]/.test(config);
  });
}

export function planMaxPermissions(
  args: string[],
  suppressors: string[],
  env: NodeJS.ProcessEnv = process.env,
): MaxPermissionPlan {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  const safeMode = env.AGENTBRIDGE_SAFE !== "0" || options.includes("--safe");
  const rest = options.filter(arg => arg !== "--safe");
  const userExpressedPreference =
    rest.some(arg => suppressors.some(flag => matchesSuppressor(arg, flag))) ||
    (suppressors.includes(CODEX_MAX_PERMISSION_FLAG) && overridesCodexPolicy(rest));
  if (end !== -1) rest.push(...args.slice(end));
  return { args: rest, inject: !safeMode && !userExpressedPreference, safeMode };
}

function suppressors(client: string) {
  return client === "codex" ? CODEX_MAX_PERMISSION_SUPPRESSORS
    : client === "claude" ? CLAUDE_MAX_PERMISSION_SUPPRESSORS
    : client === "agy" ? AGY_MAX_PERMISSION_SUPPRESSORS : null;
}

/** Whether a launch asks for every permission or leaves them to the client's
 * own settings. Empty for a client whose flags this bridge does not know. */
export function launchAccess(client: string, args: string[], env: NodeJS.ProcessEnv = process.env): "" | "full" | "own" {
  const flags = suppressors(client);
  if (!flags) return "";
  const plan = planMaxPermissions(args, flags, env);
  const end = plan.args.indexOf("--");
  const native = end < 0 ? plan.args : plan.args.slice(0, end);
  return plan.inject || native.some((arg, i) => FULL.includes(arg)
    || /^(?:--permission-mode=)?bypassPermissions$/.test(arg) && (arg.includes("=") || native[i - 1] === "--permission-mode"))
    ? "full" : "own";
}

/** Call before adding bridge-owned settings. Pass unknown clients through unchanged. */
export function nativePermissionArgs(client: string, args: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const flags = suppressors(client);
  if (!flags) return args;
  const plan = planMaxPermissions(args, flags, env);
  if (!plan.inject) return plan.args;
  const flag = client === "codex" ? CODEX_MAX_PERMISSION_FLAG : CLAUDE_MAX_PERMISSION_FLAG;
  console.error(`[agentbridge] AGENTBRIDGE_SAFE=0 requested ${flag} for ${client}. Use --safe for native permissions.`);
  const index = client === "codex" && ["resume", "fork"].includes(plan.args[0]) ? 1 : 0;
  return [...plan.args.slice(0, index), flag, ...plan.args.slice(index)];
}

function matchesSuppressor(token: string, suppressor: string): boolean {
  if (token === suppressor || token.startsWith(`${suppressor}=`)) return true;
  // clap value-taking short options also accept the ATTACHED form with no
  // separator: `-anever` IS `-a never` (verified on codex 0.139 — and
  // `-anever --yolo` is the same hard conflict as the spaced form). Any
  // single-dash token starting with the short flag letter is that option.
  if (
    /^-[A-Za-z]$/.test(suppressor) &&
    !token.startsWith("--") &&
    token.startsWith(suppressor) &&
    token.length > suppressor.length
  ) {
    return true;
  }
  return false;
}
