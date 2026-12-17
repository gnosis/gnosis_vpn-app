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
  options: { live?: boolean; listOpen?: boolean } = {},
): DestinationMode {
  return {
    active,
    mode: options.live
      ? { mode: "live", auto: true }
      : { mode: "auto", pending: null },
    listOpen: options.listOpen ?? false,
    confirming: false,
    preferredLocation: null,
    resumeLastSession: false,
    quickProbe: null,
  };
}

function next(
  mode: DestinationMode,
  status: ModeAppState,
  warm: string | null = null,
  last: { command: ProbeCommand; at: number } | null = null,
  now = 10_000,
): ProbeCommand | null {
  return nextProbeCommand({ mode, warm, status, last, now });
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

  it("moves the probe to the warm exit while the list is open", () => {
    const listOpen = model("uk", { listOpen: true });

    expect(next(listOpen, disconnected(["uk"]), "usa")).toEqual({
      type: "probe",
      id: "usa",
    });
  });

  it("keeps the card's exit while the list is open but nothing is warm yet", () => {
    const listOpen = model("uk", { listOpen: true });

    expect(next(listOpen, disconnected(["uk"]))).toBe(null);
  });

  it("returns to the card's exit once the list closes, whatever was warm", () => {
    expect(next(model("uk"), disconnected(["usa"]), "usa")).toEqual({
      type: "probe",
      id: "uk",
    });
  });
});

describe("nextProbeCommand — connected", () => {
  it("opens the second session on the warm exit beside the connection's", () => {
    const listOpen = model("uk", { live: true, listOpen: true });

    expect(next(listOpen, connectedTo("uk"), "usa")).toEqual({
      type: "probe",
      id: "usa",
    });
    expect(next(listOpen, connectedTo("uk", ["uk", "usa"]), "usa")).toBe(null);
  });

  it("never probes the connected exit, which the connection already probes", () => {
    const listOpen = model("uk", { live: true, listOpen: true });

    expect(next(listOpen, connectedTo("uk"), "uk")).toBe(null);
  });

  it("unprobes the second session once the list closes", () => {
    const live = model("uk", { live: true });

    expect(next(live, connectedTo("uk", ["uk", "usa"]), "usa")).toEqual({
      type: "unprobe",
    });
  });

  it("unprobes when the warm exit becomes the connected one", () => {
    const listOpen = model("uk", { live: true, listOpen: true });

    expect(next(listOpen, connectedTo("uk", ["uk", "usa"]), "uk")).toEqual({
      type: "unprobe",
    });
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
    const listOpen = model("uk", { listOpen: true });

    expect(
      next(listOpen, disconnected(["uk"]), "usa", {
        command: probeUk,
        at: 10_000,
      }, 10_001),
    ).toEqual({ type: "probe", id: "usa" });
  });
});
