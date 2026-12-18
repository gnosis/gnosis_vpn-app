import { describe, expect, it } from "vitest";
import type {
  DestinationState,
  QuickProbeState,
} from "@src/services/vpnService.ts";
import type { ModeAppState } from "./destinationMode.ts";
import {
  hoverQuickProbe,
  IDLE_SCHEDULE,
  nextQuickProbe,
  QUICK_PROBE_LIST_REPROBE_MS,
  QUICK_PROBE_TIMEOUT_MS,
  quickProbeAnswered,
} from "./quickProbeScheduler.ts";
import {
  checkedQuickProbe,
  makeDestination,
  noPathRouteHealth,
  probeViewFor,
  scoredRouteHealth,
} from "@src/testing/destinations.ts";

const SLOTS = { total: 8, available: 6, connected: 2 };

function dest(
  id: string,
  score: number,
  quick_probe: QuickProbeState | null = null,
): DestinationState {
  return {
    destination: makeDestination({ id }),
    route_health: { ...scoredRouteHealth(score), quick_probe },
  };
}

/** A quick probe the daemon runs on `id` right now, since `since`. */
function quickProbing(
  id: string,
  score: number,
  since: number,
): DestinationState {
  const base = dest(id, score);
  return {
    ...base,
    route_health: { ...base.route_health!, quick_probing_since: since },
  };
}

function noRoute(id: string): DestinationState {
  return {
    destination: makeDestination({ id }),
    route_health: noPathRouteHealth(),
  };
}

function statusFor(
  destinations: Record<string, DestinationState>,
): ModeAppState {
  return {
    availableDestinations: Object.values(destinations).map((d) =>
      d.destination
    ),
    destinations,
    connection: { type: "disconnected" },
    probes: [],
    recent: [],
  };
}

describe("nextQuickProbe — which exit to check next", () => {
  it("starts with the best ranked destination that is not the active one", () => {
    const status = statusFor({
      best: dest("best", 100),
      good: dest("good", 75),
      ok: dest("ok", 10),
    });

    const { issue, schedule } = nextQuickProbe(
      IDLE_SCHEDULE,
      status,
      "best",
      0,
    );

    expect(issue).toBe("good");
    expect(schedule.inFlight).toEqual({ id: "good", issuedAt: 0 });
  });

  it("walks in the daemon's order, not by score or the record's key order", () => {
    const first = dest("first", 30);
    const second = dest("second", 90);
    const status = {
      ...statusFor({ first, second }),
      destinations: { second, first },
    };

    expect(nextQuickProbe(IDLE_SCHEDULE, status, null, 0).issue).toBe(
      "first",
    );
  });

  it("skips destinations the daemon would refuse: no route, or a check already running", () => {
    const status = statusFor({
      best: quickProbing("best", 100, 0),
      nowhere: noRoute("nowhere"),
      ok: dest("ok", 10),
    });

    expect(nextQuickProbe(IDLE_SCHEDULE, status, null, 0).issue).toBe("ok");
  });

  it("skips a result younger than the freshness guard and redoes an older one", () => {
    const fresh = dest("fresh", 100, checkedQuickProbe(SLOTS, 100, 1_000));
    const stale = dest("stale", 75, checkedQuickProbe(SLOTS, 100, 0));
    const now = 1_000 + QUICK_PROBE_LIST_REPROBE_MS - 1;

    expect(
      nextQuickProbe(IDLE_SCHEDULE, statusFor({ fresh, stale }), null, now)
        .issue,
    ).toBe("stale");
    expect(
      nextQuickProbe(IDLE_SCHEDULE, statusFor({ fresh }), null, now).issue,
    ).toBe(null);
    expect(
      nextQuickProbe(IDLE_SCHEDULE, statusFor({ fresh }), null, now + 1).issue,
    ).toBe("fresh");
  });

  it("waits while the check in flight has no result yet", () => {
    const inFlight = { inFlight: { id: "a", issuedAt: 100 } };
    const status = statusFor({
      a: quickProbing("a", 40, 100),
      b: dest("b", 10),
    });

    const next = nextQuickProbe(inFlight, status, null, 200);

    expect(next.issue).toBe(null);
    expect(next.schedule).toEqual(inFlight);
  });

  it("stops waiting once the exit in flight is picked or probed", () => {
    const inFlight = { inFlight: { id: "a", issuedAt: 100 } };
    const status = statusFor({
      a: quickProbing("a", 40, 100),
      b: dest("b", 10),
    });
    const probed = { ...status, probes: [probeViewFor("a", SLOTS)] };

    expect(nextQuickProbe(inFlight, status, "a", 200).issue).toBe("b");
    expect(nextQuickProbe(inFlight, probed, null, 200).issue).toBe("b");
  });

  it("never issues a check on an exit a probe already reports on", () => {
    const status = {
      ...statusFor({ a: dest("a", 100), b: dest("b", 40) }),
      probes: [probeViewFor("a", SLOTS)],
    };

    expect(nextQuickProbe(IDLE_SCHEDULE, status, null, 0).issue).toBe("b");
  });

  it("moves on once the result lands, but not on a result older than the request", () => {
    const inFlight = { inFlight: { id: "a", issuedAt: 100 } };
    const older = statusFor({
      a: dest("a", 40, checkedQuickProbe(SLOTS, 100, 50)),
      b: dest("b", 10),
    });
    const landed = statusFor({
      a: dest("a", 40, checkedQuickProbe(SLOTS, 100, 150)),
      b: dest("b", 10),
    });

    expect(nextQuickProbe(inFlight, older, null, 200).issue).toBe(null);
    expect(nextQuickProbe(inFlight, landed, null, 200).issue).toBe("b");
  });

  it("treats a failed check as a result too", () => {
    const inFlight = { inFlight: { id: "a", issuedAt: 100 } };
    const status = statusFor({
      a: dest("a", 40, {
        type: "failed",
        checked_at: 150,
        error: "timeout",
      }),
      b: dest("b", 10),
    });

    expect(nextQuickProbe(inFlight, status, null, 200).issue).toBe("b");
  });

  it("abandons a check by the clock when its result never arrives", () => {
    const inFlight = { inFlight: { id: "a", issuedAt: 100 } };
    const status = statusFor({
      a: quickProbing("a", 40, 100),
      b: dest("b", 10),
    });

    expect(
      nextQuickProbe(inFlight, status, null, 100 + QUICK_PROBE_TIMEOUT_MS - 1)
        .issue,
    ).toBe(null);
    expect(
      nextQuickProbe(inFlight, status, null, 100 + QUICK_PROBE_TIMEOUT_MS)
        .issue,
    ).toBe("b");
  });

  it("issues nothing when every candidate is fresh, and idles the schedule", () => {
    const status = statusFor({
      a: dest("a", 40, checkedQuickProbe(SLOTS, 100, 0)),
    });

    const next = nextQuickProbe(IDLE_SCHEDULE, status, null, 1);

    expect(next.issue).toBe(null);
    expect(next.schedule).toEqual(IDLE_SCHEDULE);
  });
});

describe("quickProbeAnswered — the daemon's immediate reply", () => {
  it("keeps the schedule when the check was accepted", () => {
    const schedule = { inFlight: { id: "a", issuedAt: 0 } };

    expect(quickProbeAnswered(schedule, "a", true)).toEqual(schedule);
  });

  it("clears the flight when the daemon refused, so the next poll moves on", () => {
    const schedule = { inFlight: { id: "a", issuedAt: 0 } };

    expect(quickProbeAnswered(schedule, "a", false)).toEqual(IDLE_SCHEDULE);
  });

  it("ignores a reply for a check that is no longer the one in flight", () => {
    const schedule = { inFlight: { id: "b", issuedAt: 5 } };

    expect(quickProbeAnswered(schedule, "a", false)).toEqual(schedule);
  });
});

describe("hoverQuickProbe — the exit under the pointer", () => {
  const NOW = QUICK_PROBE_LIST_REPROBE_MS * 2;

  it("checks a hovered exit that has no result yet", () => {
    const status = statusFor({ a: dest("a", 40) });

    expect(hoverQuickProbe(status, "a", null, NOW)).toBe("a");
  });

  it("leaves a fresh result alone", () => {
    const fresh = checkedQuickProbe(SLOTS, 100, NOW - 1);
    const status = statusFor({ a: dest("a", 40, fresh) });

    expect(hoverQuickProbe(status, "a", null, NOW)).toBe(null);
  });

  it("redoes a result that went stale under the pointer", () => {
    const stale = checkedQuickProbe(
      SLOTS,
      100,
      NOW - QUICK_PROBE_LIST_REPROBE_MS,
    );
    const status = statusFor({ a: dest("a", 40, stale) });

    expect(hoverQuickProbe(status, "a", null, NOW)).toBe("a");
  });

  it("issues nothing while nothing is hovered", () => {
    const status = statusFor({ a: dest("a", 40) });

    expect(hoverQuickProbe(status, null, null, NOW)).toBe(null);
  });

  it("skips an exit already being checked, probed, active or without a route", () => {
    const status = {
      ...statusFor({
        checking: quickProbing("checking", 40, NOW - 1),
        probed: dest("probed", 40),
        active: dest("active", 40),
        unroutable: noRoute("unroutable"),
      }),
      probes: [probeViewFor("probed", SLOTS)],
    };

    for (const id of ["checking", "probed", "active", "unroutable"]) {
      expect(hoverQuickProbe(status, id, "active", NOW)).toBe(null);
    }
  });
});
