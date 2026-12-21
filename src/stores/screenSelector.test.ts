import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DestinationState,
  RouteHealthView,
  RunMode,
  StartupIssue,
  StatusResponse,
} from "@src/services/vpnService.ts";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

import {
  AppScreen,
  createScreenSelector,
  MAXIMUM_DELAY_TIME,
} from "./screenSelector.ts";
import {
  eligibleRouteHealth,
  makeDestination,
  noPathRouteHealth,
  scoredRouteHealth,
  unscoredRouteHealth,
} from "@src/testing/destinations.ts";

const RUNNING: RunMode = {
  type: "running",
  funding_status: null,
  hopr_status: null,
  channel_maintenance: { type: "ok" },
};
const WARMUP: RunMode = {
  type: "warmup",
  stage: "starting_node",
  issue: null,
};
const DEPLOYING_SAFE: RunMode = {
  type: "deploying_safe",
  node_address: "0xnode",
};
const LOOKING_UP_SAFE: RunMode = { type: "init", issue: null };
const PREPARING_SAFE: RunMode = {
  type: "preparing_safe",
  node_address: "0xnode",
  node_xdai: 0n,
  node_wxhopr: 0n,
  issue: null,
  balance_recommendation: null,
};

function issue(message: string): StartupIssue {
  return { kind: { type: "other" }, message, since: 0 };
}

function failedSafeDeployment(
  funded: boolean,
): RunMode {
  return {
    type: "preparing_safe",
    node_address: "0xnode",
    node_xdai: funded ? 10n : 0n,
    node_wxhopr: funded ? 10n : 0n,
    issue: issue("deploy tx reverted"),
    balance_recommendation: {
      wxhopr: 5n,
      xdai: 5n,
      channel_stakes: 0n,
      pix_pool: 0n,
      fee_to_start: 0n,
      txs_to_start: 0,
      xdai_fee_per_tx: 0n,
      topup_headroom: 0n,
      kept_from_data: 0n,
    },
  };
}

function destination(route_health: RouteHealthView): DestinationState {
  return {
    destination: makeDestination({
      geo: { country: "br", source: { type: "announced_ip" } },
    }),
    route_health,
  };
}

function status(
  run_mode: RunMode,
  destinations: DestinationState[] = [],
): StatusResponse {
  return {
    run_mode,
    destinations,
    target: null,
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

describe("createScreenSelector", () => {
  let screenOf: (s: StatusResponse) => AppScreen;

  beforeEach(() => {
    const select = createScreenSelector();
    screenOf = (s) => select(s)[0];
  });

  it("syncs on the way to main while the daemon warms up", () => {
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Synchronization);
  });

  it("syncs on the way to main while the safe is deploying", () => {
    expect(screenOf(status(DEPLOYING_SAFE))).toBe(AppScreen.Synchronization);
  });

  it("delays main while the only destination has no route yet", () => {
    expect(screenOf(status(RUNNING, [destination(noPathRouteHealth())]))).toBe(
      AppScreen.Synchronization,
    );
  });

  it("waits for exits while a running daemon has none checked yet", () => {
    expect(createScreenSelector()(status(RUNNING))).toEqual([
      AppScreen.Synchronization,
      "Looking for exits",
      null,
    ]);
  });

  it("still waits for an exit after the app started the worker itself", () => {
    expect(screenOf(status({ type: "not_running" }))).toBe(AppScreen.Main);
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Synchronization);
    expect(screenOf(status(RUNNING))).toBe(AppScreen.Synchronization);
    expect(screenOf(status(RUNNING, [destination(noPathRouteHealth())]))).toBe(
      AppScreen.Synchronization,
    );
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(AppScreen.Main);
  });

  it("gives up waiting for exits after the maximum delay", () => {
    invokeMock.mockResolvedValue(undefined);
    vi.useFakeTimers();
    try {
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Synchronization);
      vi.advanceTimersByTime(MAXIMUM_DELAY_TIME + 1);
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Main);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits the full delay again for a node onboarded later in the run", () => {
    invokeMock.mockResolvedValue(undefined);
    vi.useFakeTimers();
    try {
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Synchronization);
      expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
        .toBe(AppScreen.Main);
      vi.advanceTimersByTime(MAXIMUM_DELAY_TIME + 1);

      expect(screenOf(status(PREPARING_SAFE))).toBe(AppScreen.Onboarding);
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Synchronization);
      vi.advanceTimersByTime(MAXIMUM_DELAY_TIME + 1);
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Main);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits again after onboarding when the earlier wait had timed out", () => {
    invokeMock.mockResolvedValue(undefined);
    vi.useFakeTimers();
    try {
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Synchronization);
      vi.advanceTimersByTime(MAXIMUM_DELAY_TIME + 1);
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Main);

      expect(screenOf(status(PREPARING_SAFE))).toBe(AppScreen.Onboarding);
      expect(screenOf(status(RUNNING))).toBe(AppScreen.Synchronization);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reaches main once the daemon scores an exit, checked or not", () => {
    expect(screenOf(status(RUNNING, [destination(scoredRouteHealth(5))])))
      .toBe(AppScreen.Main);
  });

  it("keeps waiting while the only exit's last check found it full", () => {
    const full = unscoredRouteHealth({ type: "full" });
    expect(screenOf(status(RUNNING, [destination(full)]))).toBe(
      AppScreen.Synchronization,
    );
  });

  it("reaches main once a destination is ready", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(
        AppScreen.Main,
      );
  });

  it("stays on main when the daemon warms up again", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(
        AppScreen.Main,
      );
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Main);
  });

  it("stays on main when every destination loses its route", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(
        AppScreen.Main,
      );
    expect(screenOf(status(RUNNING, [destination(noPathRouteHealth())]))).toBe(
      AppScreen.Main,
    );
  });

  it("stays on main when the safe redeploys", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(
        AppScreen.Main,
      );
    expect(screenOf(status(DEPLOYING_SAFE))).toBe(AppScreen.Main);
  });

  it("still syncs for the first warmup after the service was not running", () => {
    expect(screenOf(status({ type: "not_running" }))).toBe(AppScreen.Main);
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Synchronization);
  });

  it("syncs again for a node onboarded after main", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(AppScreen.Main);
    expect(screenOf(status(PREPARING_SAFE))).toBe(AppScreen.Onboarding);
    expect(screenOf(status(DEPLOYING_SAFE))).toBe(AppScreen.Synchronization);
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Synchronization);
  });

  it("keeps onboarding reachable after main", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(
        AppScreen.Main,
      );
    expect(screenOf(status(PREPARING_SAFE))).toBe(AppScreen.Onboarding);
  });

  it("keeps syncing while a failed safe deployment retries", () => {
    const select = createScreenSelector();
    select(status(DEPLOYING_SAFE));
    expect(select(status(failedSafeDeployment(true)))).toEqual([
      AppScreen.Synchronization,
      "Safe deployment failed, retrying",
      issue("deploy tx reverted"),
    ]);
  });

  it("onboards after a failed safe deployment that needs funds", () => {
    screenOf(status(DEPLOYING_SAFE));
    expect(screenOf(status(failedSafeDeployment(false)))).toBe(
      AppScreen.Onboarding,
    );
  });

  it("onboards on a safe error before any deployment started", () => {
    expect(screenOf(status(failedSafeDeployment(true)))).toBe(
      AppScreen.Onboarding,
    );
  });

  it("reports the warmup error as the recovery reason", () => {
    const select = createScreenSelector();
    const failing: RunMode = {
      type: "warmup",
      stage: "starting_node",
      issue: issue("safe 0xabc does not exist"),
    };
    expect(select(status(failing))[2]?.message).toBe(
      "safe 0xabc does not exist",
    );
    expect(select(status(WARMUP))[2]).toBeNull();
  });

  it("holds the initialization screen while the safe lookup runs", () => {
    const select = createScreenSelector();
    expect(select(status(LOOKING_UP_SAFE))).toEqual([
      AppScreen.Initialization,
      "Checking for an existing safe",
      null,
    ]);
  });

  it("reports a failing safe lookup as the recovery reason", () => {
    const select = createScreenSelector();
    const unreachable = issue("blokli unreachable");
    const failing: RunMode = { type: "init", issue: unreachable };
    expect(select(status(failing))).toEqual([
      AppScreen.Initialization,
      "Checking for an existing safe",
      unreachable,
    ]);
  });

  it("goes straight to onboarding on a first run", () => {
    expect(screenOf(status(LOOKING_UP_SAFE))).toBe(AppScreen.Initialization);
    expect(screenOf(status(PREPARING_SAFE))).toBe(AppScreen.Onboarding);
  });

  it("syncs once the lookup finds a safe", () => {
    expect(screenOf(status(LOOKING_UP_SAFE))).toBe(AppScreen.Initialization);
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Synchronization);
  });

  it("stays on main when the daemon restarts its safe lookup", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(AppScreen.Main);
    expect(screenOf(status(LOOKING_UP_SAFE))).toBe(AppScreen.Main);
  });

  it("gives each app run its own gate", () => {
    expect(screenOf(status(RUNNING, [destination(eligibleRouteHealth())])))
      .toBe(
        AppScreen.Main,
      );
    expect(screenOf(status(WARMUP))).toBe(AppScreen.Main);
    const nextRun = createScreenSelector();
    expect(nextRun(status(WARMUP))[0]).toBe(AppScreen.Synchronization);
  });
});
