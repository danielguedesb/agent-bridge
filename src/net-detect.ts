/** Detect addresses for broker invitations and diagnose connection failures on join. */
import { networkInterfaces } from "os";

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  ipv4: string | null;
  backendState: string | null;
}

export interface ConnectionCard {
  primary: string | null;
  lines: string[];
}

/** Tailscale uses only the 100.64.0.0/10 part of 100.x. */
export function isTailscaleCgnat(host: string): boolean {
  const m = /^100\.(\d{1,3})\./.exec(host);
  if (!m) return false;
  const octet = Number(m[1]);
  return octet >= 64 && octet <= 127;
}

/** Exclude empty, loopback and wildcard addresses from invitation URLs. */
function isPrimaryCandidate(host: string): boolean {
  if (!host) return false;
  if (new Set(["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"]).has(host)) return false;
  if (/^127\./.test(host)) return false;
  return true;
}

const NULL_TS: TailscaleStatus = { installed: false, running: false, ipv4: null, backendState: null };

/** Probe Tailscale status. Missing command, timeout or malformed JSON returns NULL_TS. */
export async function detectTailscale(): Promise<TailscaleStatus> {
  try {
    const proc = Bun.spawn(["tailscale", "status", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });

    const textP = new Response(proc.stdout).text();
    // Killing the child closes stdout and settles the pending read.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutP = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
        reject(new Error("timeout"));
      }, 2000);
    });

    const text = await Promise.race([textP, timeoutP]);
    if (timer) clearTimeout(timer); // textP won — don't leak the 2s timer
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null) return NULL_TS;

    const p = parsed as Record<string, unknown>;
    const backendState = typeof p.BackendState === "string" ? p.BackendState : null;
    const running = backendState === "Running";
    const selfIps: unknown = (p.Self as Record<string, unknown> | undefined)?.TailscaleIPs;
    const ips: string[] = Array.isArray(selfIps) ? (selfIps as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const ipv4 = ips.find(isTailscaleCgnat) ?? null;

    return { installed: true, running, ipv4, backendState };
  } catch {
    return NULL_TS;
  }
}

/** Collect distinct non-loopback IPv4 addresses. */
export function localIPv4s(): string[] {
  const seen = new Set<string>();
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (!iface.internal && iface.family === "IPv4" && !iface.address.startsWith("127.")) {
        seen.add(iface.address);
      }
    }
  }
  return [...seen];
}

/**
 * Suggest an invitation address in order of preference. A detected Tailscale
 * address comes first, then an explicit bind host, then the first LAN IP.
 */
export function buildConnectionCard(opts: {
  bindHost: string;
  brokerPort: number;
  tailscale: TailscaleStatus;
  lanIps: string[];
}): ConnectionCard {
  const { bindHost, brokerPort, tailscale, lanIps } = opts;

  let primary: string | null = null;
  if (tailscale.running && tailscale.ipv4) {
    primary = tailscale.ipv4;
  } else if (isPrimaryCandidate(bindHost)) {
    primary = bindHost;
  } else if (lanIps.length > 0) {
    primary = lanIps[0]!;
  }

  const lines: string[] = [];

  if (tailscale.running && tailscale.ipv4) {
    lines.push(`  Tailscale:  ${tailscale.ipv4}`);
  } else if (tailscale.installed) {
    lines.push(`  Tailscale:  inactive (${tailscale.backendState ?? "unknown state"})`);
  } else {
    lines.push("  Tailscale:  unavailable");
  }
  if (lanIps.length > 0) lines.push(`  LAN:        ${lanIps.join(", ")}`);
  lines.push(`  Listening:  ${bindHost || "127.0.0.1"}`);

  lines.push("");
  lines.push("── Invite a collaborator from the broker machine ──");
  const url = `ws://${primary ?? "127.0.0.1"}:${brokerPort}/ws`;
  if (primary && primary !== bindHost && bindHost !== "0.0.0.0") {
    lines.push(`  Before sending remote invitations, restart the broker with --host ${primary}.`);
  }
  lines.push(`  Broker URL: ${url}`);
  // Only the broker can issue a token recognized by its own store.
  lines.push("  Issue a token, grant access and print the commands for the recipient.");
  lines.push(`  abg room invite <roomId> <identityId>${primary ? ` --broker-url ${url}` : ""}`);

  if (!tailscale.running) {
    lines.push("");
    lines.push("── Set up Tailscale for remote access ──");
    lines.push("  1. Review and run the installer on the remote machine.");
    lines.push("     curl -fsSL https://tailscale.com/install.sh | sh");
    lines.push("  2. Join your tailnet using either method.");
    lines.push("     • Ask an administrator for an invite from https://login.tailscale.com.");
    lines.push("     • Run tailscale up --authkey=<pre-auth-key> with a key from the admin console.");
  }

  if (!primary) {
    lines.push("");
    lines.push("  ⚠️ Broker is reachable only on this machine. For remote access, bind --host to a Tailscale or LAN IP.");
  }

  return { primary, lines };
}

/** Try the broker WebSocket and return a recovery hint on failure. */
export async function probeBroker(
  url: string,
  timeoutMs = 5000,
): Promise<{ ok: boolean; hint: string | null }> {
  const hostMatch = /^wss?:\/\/([^/:]+)/.exec(url);
  const host = hostMatch?.[1] ?? "";

  const ts = await detectTailscale();

  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean, hint: string | null): void => {
      if (done) return;
      done = true;
      resolve({ ok, hint });
    };

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      finish(false, "Invalid broker URL.");
      return;
    }

    const buildFailHint = (): string => {
      if (isTailscaleCgnat(host) && !ts.running) {
        return "Run tailscale up to connect to the tailnet first.";
      }
      return "Connection refused or timed out. Check that the broker is running, verify the host and port (default 4700), and check the firewall.";
    };

    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      finish(false, buildFailHint());
    }, timeoutMs);

    ws.onopen = () => {
      clearTimeout(timer);
      finish(true, null); // set done BEFORE ws.close() so the resulting onclose is a no-op
      ws.close();
    };

    ws.onerror = () => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closing */ }
      finish(false, buildFailHint());
    };

    // Closed before open (e.g. broker sends a WS Close on auth failure) → report
    // unreachable now instead of waiting out the full timeout. The `done` guard makes
    // this a no-op when onopen/onerror already settled (onopen's ws.close() fires it).
    ws.onclose = () => {
      clearTimeout(timer);
      finish(false, buildFailHint());
    };
  });
}
