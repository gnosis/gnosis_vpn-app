import { describe, expect, it } from "vitest";
import type { DestinationState } from "@src/services/vpnService.ts";
import type { DestinationMode, ModeAppState } from "./destinationMode.ts";
import {
  nextProbeCommand,
  PROBE_RETRY_MS,
  type ProbeCommand,
} from "./userProbe.ts";
import {
  makeDestination,
  probeViewFor,
  scoredRouteHealth,
} from "@src/testing/destinations.ts";

const SLOTS = { total: 8, available: 6, connected: 2 };

function dest(id: string): DestinationState {
  return {
    destination: makeDestination({ id }),
    route_health: scoredRouteHealth(70),
  };
}

const EXITS = { uk: dest("uk"), usa: dest("usa"), fr: dest("fr") };

function disconnected(probed: string[] = []): ModeAppState {
  return {
    availableDestinations: Object.values(EXITS).map((d) => d.destination),
    destinations: EXITS,
    connection: { type: "disconnected" },
    probes: probed.map((id) => probeViewFor(id, SLOTS)),
    recent: [],
  };
}

function connectedTo(id: string, probed: string[] = [id]): ModeAppState {
  return {
    ...disconnected(probed),
    connection: {
      type: "connected",
      destination: id,
      since: 0,
      tunnel_ping_rtt: null,
      stall: null,
      pix: null,
    },
  };
}

function model(
  active: string | null,
  options: { live?: boolean } = {},
): DestinationMode {
  return {
    active,
    mode: options.live
      ? { mode: "live", auto: true }
      : { mode: "auto", pending: null },
    listOpen: false,
    confirming: false,
    preferredLocation: null,
    resumeLastSession: false,
    quickProbe: null,
  };
}

function next(
  mode: DestinationMode,
  status: ModeAppState,
  switchPreview: string | null = null,
  last: { command: ProbeCommand; at: number } | null = null,
  now = 10_000,
): ProbeCommand | null {
  return nextProbeCommand({ mode, switchPreview, status, last, now });
}

describe("nextProbeCommand — disconnected", () => {
  it("probes the card's exit until the daemon reports a probe on it", () => {
    expect(next(model("uk"), disconnected())).toEqual({
      type: "probe",
      id: "uk",
    });
    expect(next(model("uk"), disconnected(["uk"]))).toBe(null);
  });

  it("probes nothing while no exit is active", () => {
    expect(next(model(null), disconnected())).toBe(null);
  });
});

describe("nextProbeCommand — switch preview", () => {
  it("opens the second session on the exit the cost view shows", () => {
    const live = model("uk", { live: true });

    expect(next(live, connectedTo("uk"), "usa")).toEqual({
      type: "probe",
      id: "usa",
    });
    expect(next(live, connectedTo("uk", ["uk", "usa"]), "usa")).toBe(null);
  });

  it("never probes the connected exit, which the connection already probes", () => {
    expect(next(model("uk", { live: true }), connectedTo("uk"), "uk")).toBe(
      null,
    );
  });

  it("unprobes the preview once the cost view is cancelled", () => {
    const live = model("uk", { live: true });

    expect(next(live, connectedTo("uk", ["uk", "usa"]))).toEqual({
      type: "unprobe",
    });
  });

  it("keeps the preview's probe once the switch is confirmed, before the status shows it", () => {
    const switching = model("usa", { live: true });

    expect(next(switching, connectedTo("uk", ["uk", "usa"]))).toBe(null);
  });

  it("leaves the connection's own probe alone", () => {
    expect(next(model("uk", { live: true }), connectedTo("uk"))).toBe(null);
  });
});

describe("nextProbeCommand — pacing", () => {
  it("repeats a command the status still disagrees with only every retry interval", () => {
    const probeUk: ProbeCommand = { type: "probe", id: "uk" };
    const status = disconnected();

    expect(
      next(
        model("uk"),
        status,
        null,
        { command: probeUk, at: 10_000 },
        10_000 + PROBE_RETRY_MS - 1,
      ),
    ).toBe(null);
    expect(
      next(
        model("uk"),
        status,
        null,
        { command: probeUk, at: 10_000 },
        10_000 + PROBE_RETRY_MS,
      ),
    ).toEqual(probeUk);
  });

  it("issues a different command at once", () => {
    const probeUk: ProbeCommand = { type: "probe", id: "uk" };

    expect(
      next(model("uk", { live: true }), connectedTo("uk"), "usa", {
        command: probeUk,
        at: 10_000,
      }, 10_001),
    ).toEqual({ type: "probe", id: "usa" });
  });
});
