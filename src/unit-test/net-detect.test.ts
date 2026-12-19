import { describe, expect, test } from "bun:test";
import {
  buildConnectionCard,
  detectTailscale,
  localIPv4s,
  probeBroker,
  type ConnectionCard,
  type TailscaleStatus,
} from "../net-detect";

// ── localIPv4s ────────────────────────────────────────────────────────────────

describe("localIPv4s", () => {
  test("returns an array excluding 127.x loopback addresses", () => {
    const ips = localIPv4s();
    expect(Array.isArray(ips)).toBe(true);
    for (const ip of ips) {
      expect(ip).toBeString();
      expect(ip.startsWith("127.")).toBe(false);
    }
  });
});

describe("buildConnectionCard", () => {
  const PORT = 4700;

  test("prioritizes the active Tailscale IP and warns when the broker is bound to loopback", () => {
    const ts: TailscaleStatus = {
      installed: true,
      running: true,
      ipv4: "100.90.1.42",
      backendState: "Running",
    };
    const card: ConnectionCard = buildConnectionCard({
      bindHost: "127.0.0.1",
      brokerPort: PORT,
      tailscale: ts,
      lanIps: ["192.168.1.5"],
    });

    expect(card.primary).toBe("100.90.1.42");
    expect(card.lines.some((l) => l.includes("restart the broker with --host 100.90.1.42"))).toBe(true);
    expect(card.lines.some((l) => l.includes("ws://100.90.1.42:4700/ws"))).toBe(true);
    expect(
      card.lines.some((l) => l.includes("abg room invite <roomId> <identityId> --broker-url ws://100.90.1.42:4700/ws")),
    ).toBe(true);
    expect(card.lines.some((l) => l.includes("abg room invite"))).toBe(true);
    expect(card.lines.some((l) => l.includes("abg room invite <roomId>"))).toBe(true);
    expect(card.lines.some((l) => l.includes("Set up Tailscale"))).toBe(false);
  });

  test("suggests the first LAN IP when Tailscale is unavailable", () => {
    const ts: TailscaleStatus = {
      installed: false,
      running: false,
      ipv4: null,
      backendState: null,
    };
    const card: ConnectionCard = buildConnectionCard({
      bindHost: "127.0.0.1",
      brokerPort: PORT,
      tailscale: ts,
      lanIps: ["192.168.0.100"],
    });

    expect(card.primary).toBe("192.168.0.100");
    expect(card.lines.some((l) => l.includes("ws://192.168.0.100:4700/ws"))).toBe(true);
    expect(card.lines.some((l) => l.includes("abg room invite"))).toBe(true);
    expect(card.lines.some((l) => l.includes("Set up Tailscale"))).toBe(true);
    expect(card.lines.some((l) => l.includes("tailscale.com/install.sh"))).toBe(true);
  });

  test("warns when only loopback is available", () => {
    const ts: TailscaleStatus = {
      installed: false,
      running: false,
      ipv4: null,
      backendState: null,
    };
    const card: ConnectionCard = buildConnectionCard({
      bindHost: "127.0.0.1",
      brokerPort: PORT,
      tailscale: ts,
      lanIps: [],
    });

    expect(card.primary).toBeNull();
    expect(card.lines.some((l) => l.includes("reachable only on this machine"))).toBe(true);
    expect(card.lines.some((l) => l.includes("abg room invite"))).toBe(true);
    expect(card.lines.some((l) => l.includes("abg room invite <roomId>"))).toBe(true);
    expect(card.lines.some((l) => l.includes("Set up Tailscale"))).toBe(true);
  });

  test("uses a specific bind address if Tailscale detection is unavailable", () => {
    const ts: TailscaleStatus = {
      installed: false,
      running: false,
      ipv4: null,
      backendState: null,
    };
    const card: ConnectionCard = buildConnectionCard({
      bindHost: "100.90.0.5",
      brokerPort: PORT,
      tailscale: ts,
      lanIps: [],
    });

    expect(card.primary).toBe("100.90.0.5");
    expect(card.lines.some((l) => l.includes("ws://100.90.0.5:4700/ws"))).toBe(true);
    expect(card.lines.some((l) => l.includes("abg room invite"))).toBe(true);
  });
});

// ── detectTailscale ───────────────────────────────────────────────────────────

describe("detectTailscale", () => {
  test("always returns a complete status object", async () => {
    const result = await detectTailscale();
    expect(result).toBeDefined();
    expect(typeof result.installed).toBe("boolean");
    expect(typeof result.running).toBe("boolean");
    expect(result.ipv4 === null || typeof result.ipv4 === "string").toBe(true);
    expect(result.backendState === null || typeof result.backendState === "string").toBe(true);
  });
});

// ── probeBroker ───────────────────────────────────────────────────────────────

describe("probeBroker", () => {
  test("returns a hint when the broker is unreachable", async () => {
    const result = await probeBroker("ws://127.0.0.1:1/ws", 4000);
    expect(result.ok).toBe(false);
    expect(typeof result.hint).toBe("string");
    expect((result.hint ?? "").length).toBeGreaterThan(0);
  }, 8000);
});
