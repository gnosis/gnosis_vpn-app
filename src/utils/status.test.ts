import { describe, expect, it } from "vitest";
import type {
  ChannelMaintenance,
  Connection,
  Destination,
  Disconnecting,
  RouteHealthView,
  RunMode,
  StartupIssue,
  StatusResponse,
} from "@src/services/vpnService.ts";
import type { AppState } from "@src/stores/appStore.ts";
import {
  channelMaintenanceWarning,
  connectButtonLook,
  deriveVPNStatus,
  formatStall,
  isBlockedByOtherVpn,
  isConnected,
  isConnecting,
  isDisconnected,
  isDisconnecting,
  isSwitchingDestination,
  STARTUP_ISSUE_SHOW_DELAY_MS,
  startupIssueHint,
  waitingForRouteMessage,
} from "./status.ts";
import { makeDestination } from "@src/testing/destinations.ts";

const BASE: StatusResponse = {
  run_mode: { type: "not_running" },
  destinations: [],
  target: null,
  connection: { type: "disconnected" },
  disconnecting: [],
  probes: [],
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
};

const CONNECTING: Connection = {
  type: "connecting",
  destination: "dest-1",
  since: 0,
  step: "checking_exit",
  issue: null,
  pix: null,
};

const CONNECTED: Connection = {
  type: "connected",
  destination: "dest-1",
  since: 0,
  tunnel_ping_rtt: null,
  stall: null,
  pix: null,
};

const RECONNECTING: Connection = {
  type: "reconnecting",
  destination: "dest-1",
  since: 0,
  step: "checking_exit",
  issue: null,
};

// What the daemon sends while a reconnect waits on route health.
const PHASELESS_RECONNECTING: Connection = { ...RECONNECTING, step: null };

const DISCONNECTING: Disconnecting = {
  destination: "dest-1",
  since: 0,
  phase: "disconnecting",
};

const RUNNING: RunMode = {
  type: "running",
  funding_status: null,
  hopr_status: null,
  channel_maintenance: { type: "ok" },
};

const DESTINATION: Destination = makeDestination({
  geo: { country: "br", source: { type: "announced_ip" } },
  names: { display_name: "Brazil", country: "Brazil" },
});

const BASE_APP_STATE: AppState = {
  currentScreen: "initialization" as AppState["currentScreen"],
  serviceInfo: null,
  availableDestinations: [],
  destinations: {},
  connection: { type: "disconnected" },
  disconnecting: [],
  probes: [],
  isLoading: false,
  runMode: null,
  vpnStatus: "ServiceUnavailable",
  warmupStatus: "",
  syncProgress: 0,
  syncRecoveryReason: null,
  isUpdateAvailable: false,
  availableVersion: null,
  endOfLife: null,
  targetDestination: null,
  pixChunkBytes: null,
  pixPricePerByte: 0n,
  recent: [],
  serviceMode: "normal",
  bootstrapAvailable: false,
  otherVpns: [],
  killswitch: {
    policy: { type: "off" },
    settings: { lockdown: false, lan_lockdown: false, allow_tailnet: false },
    tailscale_installed: false,
  },
  killswitchRefused: null,
  balance: null,
  packageVersion: null,
  toolkit: { status: "unknown", version: null, packageVersion: null },
  mode: {
    active: null,
    mode: { mode: "auto", pending: null },
    listOpen: false,
    confirming: false,
    preferredLocation: null,
    resumeLastSession: true,
    quickProbe: null,
  },
};

describe("isConnected", () => {
  it("returns true when connected info is present", () => {
    expect(
      isConnected({ ...BASE, connection: CONNECTED }),
    ).toBe(true);
  });

  it("returns false when connected is null", () => {
    expect(isConnected(BASE)).toBe(false);
  });
});

describe("isConnecting", () => {
  it("returns true when connecting info is present", () => {
    expect(isConnecting({ ...BASE, connection: CONNECTING })).toBe(true);
  });

  it("returns false when connecting is null", () => {
    expect(isConnecting(BASE)).toBe(false);
  });
});

describe("isDisconnecting", () => {
  it("returns true when disconnecting list is non-empty", () => {
    expect(
      isDisconnecting({ ...BASE, disconnecting: [DISCONNECTING] }),
    ).toBe(true);
  });

  it("returns false when disconnecting list is empty", () => {
    expect(isDisconnecting(BASE)).toBe(false);
  });
});

describe("isDisconnected", () => {
  it("returns true when connected, connecting and disconnecting are all absent", () => {
    expect(isDisconnected(BASE)).toBe(true);
  });

  it("returns false when connected", () => {
    expect(
      isDisconnected({ ...BASE, connection: CONNECTED }),
    ).toBe(false);
  });

  it("returns false when connecting", () => {
    expect(isDisconnected({ ...BASE, connection: CONNECTING })).toBe(false);
  });

  it("returns false when disconnecting", () => {
    expect(
      isDisconnected({ ...BASE, disconnecting: [DISCONNECTING] }),
    ).toBe(false);
  });

  it("returns false when reconnecting", () => {
    expect(isDisconnected({ ...BASE, connection: RECONNECTING })).toBe(
      false,
    );
  });

  it("returns false when a parked reconnect target remains", () => {
    expect(isDisconnected({ ...BASE, target: "dest-1" })).toBe(false);
  });
});

function appStateWithRouteHealth(
  routeHealth: RouteHealthView | null,
): AppState {
  return {
    ...BASE_APP_STATE,
    destinations: {
      "dest-1": { destination: DESTINATION, route_health: routeHealth },
    },
  };
}

function routeHealth(state: RouteHealthView["state"]): RouteHealthView {
  return {
    state,
    last_error: null,
    walked_at: null,
    quality: null,
    quick_probe: null,
    quick_probing_since: null,
  };
}

describe("deriveVPNStatus", () => {
  it("reports Reconnecting when a target is kept with nothing in flight", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
      }),
    ).toBe("Reconnecting");
  });

  it("reports Reconnecting for a reconnect sent without a phase", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
        connection: PHASELESS_RECONNECTING,
      }),
    ).toBe("Reconnecting");
  });

  it("reports Disconnected when no target remains", () => {
    expect(deriveVPNStatus({ ...BASE, run_mode: RUNNING })).toBe(
      "Disconnected",
    );
  });

  it("stays Connected while the tunnel is stalled", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
        connection: {
          ...CONNECTED,
          tunnel_ping_rtt: 12,
          stall: { since: 0, failed_pings: 2, reconnect_at: 3 },
        },
      }),
    ).toBe("Connected");
  });

  it("keeps Disconnecting while a teardown is still in flight", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
        disconnecting: [DISCONNECTING],
      }),
    ).toBe("Disconnecting");
  });

  it("keeps Connecting while a target is set", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
        connection: CONNECTING,
      }),
    ).toBe("Connecting");
  });

  it("keeps Connected while a target is set", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
        connection: CONNECTED,
      }),
    ).toBe("Connected");
  });

  it("reports Reconnecting while a reconnect attempt is in flight", () => {
    expect(
      deriveVPNStatus({
        ...BASE,
        run_mode: RUNNING,
        target: "dest-1",
        connection: RECONNECTING,
      }),
    ).toBe("Reconnecting");
  });

  it("reports the warmup stage, and Init as its first one", () => {
    const warmup: RunMode = {
      type: "warmup",
      stage: "waiting_for_funds",
      issue: null,
    };
    expect(deriveVPNStatus({ ...BASE, run_mode: warmup })).toBe(
      "waiting_for_funds",
    );
    const init: RunMode = { type: "init", issue: null };
    expect(deriveVPNStatus({ ...BASE, run_mode: init })).toBe("initializing");
  });
});

describe("waitingForRouteMessage", () => {
  it("says it is waiting while route health is still recoverable", () => {
    const state = appStateWithRouteHealth(
      routeHealth({ type: "no_route" }),
    );
    expect(waitingForRouteMessage(state, "dest-1")).toBe(
      "Waiting for route to Brazil",
    );
  });

  it("names the reason while the exit's phase blocks a connect", () => {
    const state = appStateWithRouteHealth(
      routeHealth({ type: "incompatible", offered: ["v9"] }),
    );
    expect(waitingForRouteMessage(state, "dest-1")).toBe(
      "Route to Brazil: Incompatible server version",
    );
  });

  it("waits when there is no route health at all", () => {
    expect(waitingForRouteMessage(appStateWithRouteHealth(null), "dest-1"))
      .toBe(
        "Waiting for route to Brazil",
      );
  });

  it("falls back to the id for an unknown destination", () => {
    expect(waitingForRouteMessage(BASE_APP_STATE, "dest-9")).toBe(
      "Waiting for route to dest-9",
    );
  });
});

describe("formatStall", () => {
  const stall = { since: 0, failed_pings: 2, reconnect_at: 3 };

  it("counts seconds, minutes and hours since the stall began", () => {
    expect(formatStall(stall, 18_000)).toBe("stalled 18 s (2/3)");
    expect(formatStall(stall, 150_000)).toBe("stalled 2 min (2/3)");
    expect(formatStall(stall, 7_200_000)).toBe("stalled 2 h (2/3)");
  });

  it("clamps a clock behind the daemon's to zero", () => {
    expect(formatStall({ ...stall, since: 5_000 }, 1_000)).toBe(
      "stalled 0 s (2/3)",
    );
  });
});

describe("channelMaintenanceWarning", () => {
  const running = (
    channel_maintenance: ChannelMaintenance,
  ): RunMode => ({ ...RUNNING, channel_maintenance });

  it("shows the outage age while maintenance is unavailable", () => {
    const down = running({ type: "unavailable", since: 0 });
    expect(channelMaintenanceWarning(down, 240_000)).toBe(
      "Channel maintenance down for 4 min — tunnel may degrade",
    );
  });

  it("is null while maintenance runs or the service is not running", () => {
    expect(channelMaintenanceWarning(running({ type: "ok" }), 0)).toBeNull();
    expect(channelMaintenanceWarning({ type: "not_running" }, 0)).toBeNull();
    expect(channelMaintenanceWarning(null, 0)).toBeNull();
  });
});

describe("connectButtonLook", () => {
  const cancel = { label: "Cancel", variant: "stop" };
  const disconnect = { label: "Disconnect", variant: "stop" };

  it("offers Connect while disconnected", () => {
    expect(connectButtonLook("Disconnected", null, false)).toEqual({
      label: "Connect",
      variant: "connect",
    });
  });

  it("offers Cancel while an attempt is in flight", () => {
    expect(connectButtonLook("Connecting", "dest-1", false)).toEqual(cancel);
  });

  it("offers Cancel while switching away from a connected destination", () => {
    expect(connectButtonLook("Disconnecting", "dest-2", false)).toEqual(cancel);
  });

  it("offers Cancel while a parked target waits on a route", () => {
    expect(connectButtonLook("Reconnecting", "dest-1", false)).toEqual(cancel);
  });

  it("offers Disconnect while an established tunnel reconnects", () => {
    expect(connectButtonLook("Reconnecting", "dest-1", true)).toEqual(
      disconnect,
    );
  });

  it("offers Connect once a plain disconnect is under way", () => {
    expect(connectButtonLook("Disconnecting", null, false).label).toBe(
      "Connect",
    );
  });

  it("offers Disconnect once connected", () => {
    expect(connectButtonLook("Connected", "dest-1", false)).toEqual(disconnect);
  });
});

describe("isSwitchingDestination", () => {
  it("tells a destination switch from a plain disconnect", () => {
    expect(isSwitchingDestination("Disconnecting", "dest-2")).toBe(true);
    expect(isSwitchingDestination("Disconnecting", null)).toBe(false);
    expect(isSwitchingDestination("Connecting", "dest-2")).toBe(false);
  });
});

describe("startupIssueHint", () => {
  const since = 1_000_000;
  const issue = (type: StartupIssue["kind"]["type"]): StartupIssue => ({
    kind: { type },
    message: "connector: server not healthy",
    since,
  });
  const shown = since + STARTUP_ISSUE_SHOW_DELAY_MS;

  it("stays hidden while the failure may still be a blip", () => {
    expect(startupIssueHint(issue("unreachable"), shown - 1)).toBeNull();
    expect(startupIssueHint(null, shown)).toBeNull();
  });

  it("points at the user's own network when the service is unreachable", () => {
    const hint = startupIssueHint(issue("unreachable"), shown);
    expect(hint?.text).toContain("internet connection");
    expect(hint?.action).toBeNull();
  });

  it("offers logs while the service is unavailable", () => {
    expect(startupIssueHint(issue("service_unavailable"), shown)?.action).toBe(
      "send-logs",
    );
  });

  it("offers an update when the answer can't be understood", () => {
    expect(startupIssueHint(issue("incompatible"), shown)?.action).toBe(
      "check-update",
    );
  });

  it("names the cause of an uncategorized failure", () => {
    const hint = startupIssueHint(issue("other"), shown);
    expect(hint?.text).toContain("server not healthy");
    expect(hint?.action).toBe("send-logs");
  });
});

describe("isBlockedByOtherVpn", () => {
  const otherVpns = ["wg0"];

  it("blocks a first connect while another VPN is up", () => {
    const state = {
      otherVpns,
      vpnStatus: "Disconnected",
      targetDestination: null,
    };
    expect(isBlockedByOtherVpn(state)).toBe(true);
  });

  it("never blocks a live tunnel", () => {
    const state = { otherVpns, vpnStatus: "Connected", targetDestination: "a" };
    expect(isBlockedByOtherVpn(state)).toBe(false);
  });

  it("does not block without another VPN", () => {
    const state = {
      otherVpns: [],
      vpnStatus: "Disconnected",
      targetDestination: null,
    };
    expect(isBlockedByOtherVpn(state)).toBe(false);
  });
});
