import { describe, expect, test } from "bun:test";
import {
  CLAUDE_MAX_PERMISSION_SUPPRESSORS,
  CODEX_MAX_PERMISSION_SUPPRESSORS,
  launchAccess,
  planMaxPermissions,
  nativePermissionArgs,
} from "../cli/max-permissions";

const optIn = { AGENTBRIDGE_SAFE: "0" };

describe("launchAccess", () => {
  test("names the access that a launch asks for", () => {
    for (const client of ["claude", "codex", "agy"]) {
      expect(launchAccess(client, [], optIn)).toBe("full");
      expect(launchAccess(client, ["--safe"], optIn)).toBe("own");
      expect(launchAccess(client, [], {})).toBe("own");
    }
    expect(launchAccess("codex", ["--yolo"], {})).toBe("full");
    expect(launchAccess("claude", ["--permission-mode", "bypassPermissions"], {})).toBe("full");
    expect(launchAccess("claude", ["--permission-mode", "plan"], optIn)).toBe("own");
    expect(launchAccess("codex", ["-s", "read-only"], optIn)).toBe("own");
    expect(launchAccess("claude", ["--", "--dangerously-skip-permissions"], {})).toBe("own");
    expect(launchAccess("my-client", ["--yolo"], optIn)).toBe("");
  });
});

describe("planMaxPermissions", () => {
  test("injects on opt-in and passes args through", () => {
    const plan = planMaxPermissions(["--resume", "abc"], CLAUDE_MAX_PERMISSION_SUPPRESSORS, optIn);
    expect(plan.inject).toBe(true);
    expect(plan.safeMode).toBe(false);
    expect(plan.args).toEqual(["--resume", "abc"]);
  });

  test("--safe disables injection and is stripped from the forwarded args", () => {
    const plan = planMaxPermissions(["--safe", "--resume", "abc"], CLAUDE_MAX_PERMISSION_SUPPRESSORS, optIn);
    expect(plan.inject).toBe(false);
    expect(plan.safeMode).toBe(true);
    expect(plan.args).toEqual(["--resume", "abc"]);
  });

  test("AGENTBRIDGE_SAFE=1 disables injection", () => {
    const plan = planMaxPermissions([], CLAUDE_MAX_PERMISSION_SUPPRESSORS, { AGENTBRIDGE_SAFE: "1" });
    expect(plan.inject).toBe(false);
    expect(plan.safeMode).toBe(true);
  });

  test("an explicitly passed flag suppresses injection (no double-add) without safe mode", () => {
    const plan = planMaxPermissions(
      ["--dangerously-skip-permissions"],
      CLAUDE_MAX_PERMISSION_SUPPRESSORS,
      optIn,
    );
    expect(plan.inject).toBe(false);
    expect(plan.safeMode).toBe(false);
    expect(plan.args).toEqual(["--dangerously-skip-permissions"]);
  });

  test("codex aliases: both --yolo and the long form suppress injection", () => {
    for (const alias of ["--yolo", "--dangerously-bypass-approvals-and-sandbox"]) {
      const plan = planMaxPermissions([alias], CODEX_MAX_PERMISSION_SUPPRESSORS, optIn);
      expect(plan.inject).toBe(false);
    }
  });

  test("explicit codex approval/sandbox preferences suppress injection (clap conflict guard)", () => {
    // `codex -a never --yolo` is a hard clap conflict (verified on 0.139) —
    // any explicit approval/sandbox flag must suppress the opt-in flag.
    for (const args of [
      ["-a", "never"],
      ["-a=never"],
      ["--ask-for-approval", "untrusted"],
      ["--ask-for-approval=never"],
      ["-s", "read-only"],
      ["--sandbox", "read-only"],
      ["--sandbox=workspace-write"],
    ]) {
      const plan = planMaxPermissions(args, CODEX_MAX_PERMISSION_SUPPRESSORS, optIn);
      expect(plan.inject).toBe(false);
      expect(plan.safeMode).toBe(false);
      expect(plan.args).toEqual(args);
    }
  });

  test("explicit claude permission preferences suppress injection", () => {
    for (const args of [
      ["--permission-mode", "plan"],
      ["--permission-mode=plan"],
      ["--allow-dangerously-skip-permissions"],
    ]) {
      const plan = planMaxPermissions(args, CLAUDE_MAX_PERMISSION_SUPPRESSORS, optIn);
      expect(plan.inject).toBe(false);
    }
  });

  test("clap ATTACHED short-value forms suppress injection (-anever / -sread-only)", () => {
    // clap parses `-anever` as `-a never` (verified on codex 0.139), so the
    // attached form must suppress exactly like the spaced/`=` forms — round-2
    // review caught `abg codex -anever` hard-conflicting with injected --yolo.
    for (const args of [["-anever"], ["-sread-only"], ["-a=never"]]) {
      const plan = planMaxPermissions(args, CODEX_MAX_PERMISSION_SUPPRESSORS, optIn);
      expect(plan.inject).toBe(false);
    }
  });

  test("long flags sharing a short suppressor's prefix do not suppress", () => {
    // "--ask" / "--sandboxy" are NOT --ask-for-approval/--sandbox (exact or
    // `=` only for long flags), and double-dash tokens never match the
    // attached-short rule.
    const plan = planMaxPermissions(["--ask", "--sandboxy"], CODEX_MAX_PERMISSION_SUPPRESSORS, optIn);
    expect(plan.inject).toBe(true);
  });
});

describe("nativePermissionArgs", () => {
  for (const [client, flag] of [
    ["claude", "--dangerously-skip-permissions"],
    ["agy", "--dangerously-skip-permissions"],
    ["codex", "--yolo"],
  ] as const) {
    test(`${client} keeps native permissions unless explicitly opted in`, () => {
      for (const value of [undefined, "", "1", "false", "no", " 0", "00"]) {
        expect(nativePermissionArgs(client, ["prompt"], { AGENTBRIDGE_SAFE: value })).toEqual(["prompt"]);
      }
      expect(nativePermissionArgs(client, ["prompt"], optIn)).toEqual([flag, "prompt"]);
      expect(nativePermissionArgs(client, [flag], optIn)).toEqual([flag]);
      expect(nativePermissionArgs(client, ["--safe", "prompt"], optIn)).toEqual(["prompt"]);
      expect(nativePermissionArgs(client, ["--safe", flag], optIn)).toEqual([flag]);
      expect(nativePermissionArgs(client, ["--", "--safe"], optIn)).toEqual([flag, "--", "--safe"]);
    });
  }

  test("client settings, tool restrictions and profiles override the environment", () => {
    for (const [client, args] of [
      ["claude", ["--settings", "settings.json"]],
      ["claude", ["--allowedTools", "Read"]],
      ["claude", ["--disallowed-tools=Write"]],
      ["agy", ["--settings", "settings.json"]],
      ["agy", ["--mode=plan"]],
      ["agy", ["--sandbox"]],
      ["codex", ["-c", 'approval_policy="on-request"']],
      ["codex", ["--config=sandbox_mode=read-only"]],
      ["codex", ["-csandbox_workspace_write.network_access=false"]],
      ["codex", ["--profile", "locked"]],
      ["codex", ["-plocked"]],
    ] as [string, string[]][]) {
      expect(nativePermissionArgs(client, args, optIn)).toEqual(args);
    }
    expect(nativePermissionArgs("codex", ["-c", 'model="model"'], optIn)).toEqual([
      "--yolo", "-c", 'model="model"',
    ]);
  });

  test("retains subcommand order and passes unknown clients through unchanged", () => {
    for (const command of ["resume", "fork"]) {
      expect(nativePermissionArgs("codex", [command, "id"], optIn)).toEqual([command, "--yolo", "id"]);
    }
    expect(nativePermissionArgs("custom", ["--safe", "-s"], optIn)).toEqual(["--safe", "-s"]);
  });
});
