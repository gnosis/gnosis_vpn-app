import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DestinationState,
  RunMode,
  StatusResponse,
} from "@src/services/vpnService.ts";
import { makeDestination } from "@src/testing/destinations.ts";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn((_cmd: string, _args: { message: string }) =>
    Promise.resolve()
  ),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

const RUNNING: RunMode = {
  type: "running",
  funding_status: null,
  hopr_status: null,
  channel_maintenance: { type: "ok" },
};

const DESTINATION: DestinationState = {
  destination: makeDestination({
    geo: { country: "br", source: { type: "announced_ip" } },
    names: { display_name: "Brazil", country: "Brazil" },
  }),
  route_health: null,
};

function status(target: string | null): StatusResponse {
  return {
    run_mode: RUNNING,
    destinations: [DESTINATION],
    target,
    connection: { type: "disconnected" },
    disconnecting: [],
    pix_chunk_bytes: null,
    pix_price_per_byte: 0n,
    recent: [],
    mode: "normal",
    bootstrap_available: false,
    other_vpns: [],
    killswitch: {
      policy: { type: "off" },
      settings: { lockdown: false, lan_lockdown: false, allow_tailnet: false },
      tailscale_installed: false,
    },
    probes: [],
  };
}

describe("logStatus", () => {
  // appLog dedupes against a module-level last message; reload it per case
  let logStatus: (response: StatusResponse) => void;

  beforeEach(async () => {
    invokeMock.mockClear();
    vi.resetModules();
    ({ logStatus } = await import("./appLog.ts"));
  });

  const loggedMessage = () => invokeMock.mock.lastCall?.[1].message;

  it("logs a parked reconnect instead of claiming disconnected", () => {
    logStatus(status("dest-1"));
    expect(loggedMessage()).toBe(
      "Reconnecting: dest-1 - Brazil - waiting for route",
    );
  });

  it("logs a step-less reconnect as waiting for route", () => {
    logStatus({
      ...status("dest-1"),
      connection: {
        type: "reconnecting",
        destination: "dest-1",
        since: 0,
        step: null,
        issue: null,
      },
    });
    expect(loggedMessage()).toBe(
      "Reconnecting: dest-1 - Brazil - waiting for route",
    );
  });

  it("logs disconnected when no target is left over", () => {
    logStatus(status(null));
    expect(loggedMessage()).toMatch(/^Disconnected\. Available:/);
  });
});
