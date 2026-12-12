import { describe, expect, it } from "vitest";
import type {
  Destination,
  DestinationState,
  ProbeView,
  RouteHealthView,
  Slots,
} from "@src/services/vpnService.ts";
import {
  cardConnectBlocker,
  destinationLabel,
  destinationSearchText,
  exitSecondaryCountry,
  forgetStaleQuickProbe,
  freeSlots,
  getExitData,
  isConfigOnly,
  isReady,
  isReadyForDisplay,
  isSelectable,
  isSortedByGrade,
  isVpnActive,
  modeRequestOutcome,
  modeSwitchReconnectTarget,
  NO_CONTEXT,
  pathRank,
  pickerRows,
  pickStartupTarget,
  QUICK_PROBE_MAX_AGE_MS,
  quickProbeVerdict,
  type RankContext,
  type RouteGrade,
  routeGradeLabel,
  routeGrades,
  sortAlphaDestinations,
  sortByGrade,
  sortByPath,
} from "./destinations.ts";
import {
  checkedQuickProbe,
  checkingQuickProbe,
  eligibleRouteHealth,
  gradedRouteHealth,
  makeDestination,
  noPathRouteHealth,
  notAllowedRouteHealth,
  probeViewFor,
  quickProbeCheck,
} from "@src/testing/destinations.ts";

/** Named as the backend names an exit it located in Germany. */
function germanExit(id: string): Destination {
  return makeDestination({
    id,
    address: "0x1234",
    geo: { country: "de", source: { type: "announced_ip" } },
    names: { display_name: "Germany", country: "Germany" },
  });
}

function withRouteHealth(
  id: string,
  route_health: RouteHealthView | null,
): DestinationState {
  return { destination: germanExit(id), route_health };
}

function makeEligible(id: string, percentOfBest = 100): DestinationState {
  return withRouteHealth(id, gradedRouteHealth(percentOfBest));
}

/** Routable, but the daemon has not graded its path yet. */
function makeUngraded(id: string): DestinationState {
  return withRouteHealth(id, {
    ...eligibleRouteHealth(),
    percent_of_best: null,
  });
}

const OPEN_SLOTS: Slots = { total: 8, available: 6, connected: 2 };
const FULL_SLOTS: Slots = { total: 4, available: 0, connected: 4 };

/** Graded by the daemon and measured by a quick probe. */
function makeMeasured(
  id: string,
  slots: Slots = OPEN_SLOTS,
  rtt = 100,
  percentOfBest = 100,
): DestinationState {
  return withRouteHealth(id, {
    ...gradedRouteHealth(percentOfBest),
    quick_probe: checkedQuickProbe(slots, rtt),
  });
}

/** Eligible, being re-checked right now; `last` is what the previous check left behind. */
function makeRechecking(
  id: string,
  slots: Slots = OPEN_SLOTS,
  rtt = 100,
  carried = true,
): DestinationState {
  const last = carried ? quickProbeCheck(slots, rtt) : null;
  return withRouteHealth(id, {
    ...eligibleRouteHealth(),
    quick_probe: checkingQuickProbe(last),
  });
}

function liveOn(liveId: string | null): RankContext {
  return { probes: [], liveId };
}

function makeUnavailable(id: string): DestinationState {
  return withRouteHealth(id, null);
}

describe("isReady — connectable right now", () => {
  it("accepts a routable destination with any percent of best", () => {
    expect(isReady(makeEligible("a", 100), NO_CONTEXT)).toBe(true);
    expect(isReady(makeEligible("a", 10), NO_CONTEXT)).toBe(true);
  });

  it("rejects a routable destination the daemon has not graded", () => {
    expect(isReady(makeUngraded("a"), NO_CONTEXT)).toBe(false);
  });

  it("rejects a destination the walk found no path to", () => {
    expect(isReady(withRouteHealth("a", noPathRouteHealth()), NO_CONTEXT)).toBe(
      false,
    );
  });

  it("rejects an unrecoverable destination even if it carries a percent of best", () => {
    const latched: RouteHealthView = {
      ...notAllowedRouteHealth(),
      percent_of_best: 100,
    };
    expect(isReady(withRouteHealth("a", latched), NO_CONTEXT)).toBe(false);
  });

  it("rejects a destination with no health at all", () => {
    expect(isReady(makeUnavailable("a"), NO_CONTEXT)).toBe(false);
    expect(isReady(undefined, NO_CONTEXT)).toBe(false);
  });
});

describe("isReadyForDisplay — what the list may present as usable", () => {
  it("passes the live destination through whatever its health says", () => {
    const dead = makeUnavailable("a");

    expect(isReadyForDisplay(dead, liveOn("a")), "we are connected to it").toBe(
      true,
    );
    expect(isReadyForDisplay(dead, NO_CONTEXT)).toBe(false);
  });

  it("otherwise agrees with isReady", () => {
    const ready = makeEligible("a");
    const ungraded = makeUngraded("b");

    expect(isReadyForDisplay(ready, liveOn("c"))).toBe(
      isReady(ready, liveOn("c")),
    );
    expect(isReadyForDisplay(ungraded, liveOn("c"))).toBe(
      isReady(ungraded, liveOn("c")),
    );
  });
});

describe("isSelectable — what the user may pick", () => {
  it("accepts an ungraded route: the daemon connects over any Routable route", () => {
    expect(isSelectable(makeUngraded("a"), NO_CONTEXT)).toBe(true);
  });

  it("accepts everything ready", () => {
    expect(isSelectable(makeEligible("a"), NO_CONTEXT)).toBe(true);
    expect(isSelectable(makeMeasured("a"), NO_CONTEXT)).toBe(true);
  });

  it("rejects a full exit unless we hold its last slot", () => {
    expect(isSelectable(makeMeasured("a", FULL_SLOTS), NO_CONTEXT)).toBe(false);
    expect(isSelectable(makeMeasured("a", FULL_SLOTS), liveOn("a"))).toBe(true);
  });

  it("rejects what the daemon would not connect to", () => {
    expect(isSelectable(withRouteHealth("a", noPathRouteHealth()), NO_CONTEXT))
      .toBe(false);
    expect(
      isSelectable(
        withRouteHealth("a", notAllowedRouteHealth()),
        NO_CONTEXT,
      ),
    ).toBe(false);
    expect(isSelectable(makeUnavailable("a"), NO_CONTEXT)).toBe(false);
    expect(isSelectable(undefined, NO_CONTEXT)).toBe(false);
  });
});

/** Measured, then failed by a quick probe that came after. */
function makeNotResponding(id: string, percentOfBest = 100): DestinationState {
  return withRouteHealth(id, {
    ...gradedRouteHealth(percentOfBest),
    quick_probe: { type: "failed", checked_at: 0, error: "timeout" },
  });
}

function gradeOf(
  state: DestinationState,
  context: RankContext = NO_CONTEXT,
  now = 0,
): RouteGrade {
  return routeGrades({ [state.destination.id]: state }, context, now)[
    state.destination.id
  ];
}

describe("routeGrades — verdict, path and latency as one grade", () => {
  it("blocks what the verdict blocks or nothing can select", () => {
    expect(gradeOf(makeUnavailable("a"))).toEqual({ kind: "blocked" });
    expect(gradeOf(withRouteHealth("a", noPathRouteHealth())))
      .toEqual({ kind: "blocked" });
    expect(gradeOf(makeMeasured("a", FULL_SLOTS))).toEqual({ kind: "blocked" });
    expect(gradeOf(makeNotResponding("a"))).toEqual({ kind: "blocked" });
  });

  it("blocks a failing probe and a missing API version, whatever the path", () => {
    const failing = withRouteHealth("a", {
      ...gradedRouteHealth(100),
      state: { type: "check_failed", error: "timeout" },
      quick_probe: checkedQuickProbe(OPEN_SLOTS, 100),
    });
    expect(gradeOf(failing)).toEqual({ kind: "blocked" });
    const measured = makeMeasured("a");
    const quick = measured.route_health!.quick_probe!;
    const incompatible = withRouteHealth("a", {
      ...measured.route_health!,
      quick_probe: quick.type === "checked"
        ? { ...quick, api_version: null }
        : quick,
    });
    expect(gradeOf(incompatible)).toEqual({ kind: "blocked" });
  });

  it("holds an exit nothing has checked at unconfirmed, with its path bars", () => {
    expect(gradeOf(makeEligible("a", 75))).toEqual({
      kind: "unconfirmed",
      bars: 3,
      percentOfBest: 75,
    });
    expect(gradeOf(makeUngraded("a"))).toEqual({
      kind: "unconfirmed",
      bars: null,
      percentOfBest: null,
    });
  });

  it("holds a checked exit the daemon has not graded at unconfirmed", () => {
    const checkedUngraded = withRouteHealth("a", {
      ...eligibleRouteHealth(),
      percent_of_best: null,
      quick_probe: checkedQuickProbe(OPEN_SLOTS, 100),
    });
    expect(gradeOf(checkedUngraded)).toEqual({
      kind: "unconfirmed",
      bars: null,
      percentOfBest: null,
    });
  });

  it("forgets a check older than five minutes", () => {
    expect(gradeOf(makeMeasured("a", OPEN_SLOTS, 100, 75), NO_CONTEXT, 0).kind)
      .toBe("confirmed");
    expect(
      gradeOf(
        makeMeasured("a", OPEN_SLOTS, 100, 75),
        NO_CONTEXT,
        QUICK_PROBE_MAX_AGE_MS,
      ),
    ).toEqual({ kind: "unconfirmed", bars: 3, percentOfBest: 75 });
  });

  it("cuts path bars at 90, 60 and 25 percent of the best exit", () => {
    const bars = (percentOfBest: number) => {
      const grade = gradeOf(makeMeasured("a", OPEN_SLOTS, 100, percentOfBest));
      return grade.kind === "confirmed" ? grade.bars : null;
    };
    expect([100, 90, 89, 60, 59, 25, 24, 0].map(bars)).toEqual([
      4,
      4,
      3,
      3,
      2,
      2,
      1,
      1,
    ]);
  });

  it("cuts latency the same way, against the fastest confirmed exit", () => {
    const grades = routeGrades(
      {
        fast: makeMeasured("fast", OPEN_SLOTS, 100),
        a: makeMeasured("a", OPEN_SLOTS, 111),
        b: makeMeasured("b", OPEN_SLOTS, 112),
        c: makeMeasured("c", OPEN_SLOTS, 400),
        d: makeMeasured("d", OPEN_SLOTS, 401),
      },
      NO_CONTEXT,
      0,
    );
    const bars = ["fast", "a", "b", "c", "d"].map((id) => {
      const grade = grades[id];
      return grade.kind === "confirmed" ? grade.bars : null;
    });
    expect(bars).toEqual([4, 4, 3, 2, 1]);
  });

  it("draws the weaker of path and latency", () => {
    const grades = routeGrades(
      {
        fast: makeMeasured("fast", OPEN_SLOTS, 100, 30),
        slow: makeMeasured("slow", OPEN_SLOTS, 250, 100),
      },
      NO_CONTEXT,
      0,
    );
    expect(grades.fast).toEqual({
      kind: "confirmed",
      bars: 2,
      percentOfBest: 30,
      rttFactor: 1,
    });
    expect(grades.slow).toEqual({
      kind: "confirmed",
      bars: 2,
      percentOfBest: 100,
      rttFactor: 2.5,
    });
  });

  it("times latency only against confirmed exits", () => {
    const grades = routeGrades(
      {
        full: makeMeasured("full", FULL_SLOTS, 10),
        unconfirmed: makeRechecking("unconfirmed", OPEN_SLOTS, 10, false),
        a: makeMeasured("a", OPEN_SLOTS, 100),
      },
      NO_CONTEXT,
      0,
    );
    expect(grades.a).toEqual({
      kind: "confirmed",
      bars: 4,
      percentOfBest: 100,
      rttFactor: 1,
    });
  });

  it("times the probe's latency where it measured last", () => {
    const context = {
      probes: [probeViewFor("a", OPEN_SLOTS, 300, 10)],
      liveId: null,
    };
    const grades = routeGrades(
      {
        a: makeMeasured("a", OPEN_SLOTS, 100),
        b: makeMeasured("b", OPEN_SLOTS, 100),
      },
      context,
      10,
    );
    expect(grades.a).toMatchObject({ kind: "confirmed", rttFactor: 3 });
  });

  it("keeps its grade through a re-check", () => {
    expect(gradeOf(makeRechecking("a"))).toEqual(gradeOf(makeMeasured("a")));
  });

  it("still confirms the exit we are on when we hold its last slot", () => {
    const lastSlot: Slots = { total: 8, available: 0, connected: 8 };
    expect(gradeOf(makeMeasured("a", lastSlot), liveOn("a"))).toEqual({
      kind: "confirmed",
      bars: 4,
      percentOfBest: 100,
      rttFactor: 1,
    });
  });
});

describe("pathRank — lower is better", () => {
  it("ranks graded by path bars, then ungraded, then unselectable", () => {
    const ranks = [
      makeEligible("a", 100),
      makeEligible("a", 75),
      makeEligible("a", 40),
      makeEligible("a", 10),
      makeUngraded("a"),
      makeUnavailable("a"),
    ].map((state) => pathRank(state, NO_CONTEXT));
    expect(ranks).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("ignores checks and latency", () => {
    expect(pathRank(makeNotResponding("a", 100), NO_CONTEXT)).toBe(0);
    expect(pathRank(makeMeasured("a", OPEN_SLOTS, 6_000), NO_CONTEXT)).toBe(0);
  });
});

describe("getExitData — slots and latency measured on the exit", () => {
  it("is null while nothing measured the exit", () => {
    expect(getExitData(makeEligible("a"), [])).toBe(null);
  });

  it("reads a checked quick probe", () => {
    const data = getExitData(makeMeasured("a", OPEN_SLOTS, 80), []);

    expect(data?.slots).toEqual(OPEN_SLOTS);
    expect(data?.rtt).toBe(80);
  });

  it("prefers the live probe on this destination over its quick probe", () => {
    const probe = probeViewFor("a", FULL_SLOTS, 40);

    expect(getExitData(makeMeasured("a", OPEN_SLOTS, 80), [probe])?.rtt).toBe(
      40,
    );
    expect(getExitData(makeMeasured("b", OPEN_SLOTS, 80), [probe])?.rtt).toBe(
      80,
    );
  });

  it("ignores a probe that has not measured anything yet", () => {
    const probe = { ...probeViewFor("a", FULL_SLOTS), load: null };

    expect(getExitData(makeMeasured("a", OPEN_SLOTS, 80), [probe])?.rtt).toBe(
      80,
    );
    expect(getExitData(makeEligible("a"), [probe])).toBe(null);
  });

  it("takes whichever of probe and quick probe measured last, in any probe state", () => {
    const reopening = (checkedAt: number) => ({
      ...probeViewFor("a", FULL_SLOTS, 40, checkedAt),
      state: "reopening" as const,
    });
    // makeMeasured checks at 0
    const quick = makeMeasured("a", OPEN_SLOTS, 80);

    expect(getExitData(quick, [reopening(1)])?.rtt).toBe(40);
    expect(getExitData(quick, [reopening(0)])?.rtt).toBe(40);
    const newerQuick = withRouteHealth("a", {
      ...gradedRouteHealth(100),
      quick_probe: checkedQuickProbe(OPEN_SLOTS, 80, 2),
    });
    expect(getExitData(newerQuick, [reopening(1)])?.rtt).toBe(80);
  });

  it("keeps what a running check is refreshing, timestamp and all", () => {
    const data = getExitData(makeRechecking("a", FULL_SLOTS, 80), []);

    expect(data?.slots).toEqual(FULL_SLOTS);
    expect(data?.rtt).toBe(80);
    expect(data?.checkedAt).toBe(0);
  });

  it("is null while a first check runs, with nothing to carry forward", () => {
    expect(getExitData(makeRechecking("a", OPEN_SLOTS, 80, false), []))
      .toBe(null);
  });
});

describe("freeSlots — our own session must not count against us", () => {
  it("is null without exit data", () => {
    expect(freeSlots(makeEligible("a"), NO_CONTEXT)).toBe(null);
  });

  it("gives the slot we occupy back to the destination we are on", () => {
    const full = makeMeasured("a", FULL_SLOTS);

    expect(freeSlots(full, NO_CONTEXT)).toBe(0);
    expect(freeSlots(full, liveOn("a"))).toBe(1);
    expect(freeSlots(full, liveOn("b"))).toBe(0);
  });
});

describe("isReady — exit data tightens the daemon's verdict", () => {
  it("rejects a full exit, which no connect could succeed against", () => {
    expect(isReady(makeMeasured("a", FULL_SLOTS), NO_CONTEXT)).toBe(false);
  });

  it("keeps the destination we are on ready when we hold its last slot", () => {
    expect(isReady(makeMeasured("a", FULL_SLOTS), liveOn("a"))).toBe(true);
  });

  it("stays ready on the percent of best alone while nothing measured the exit", () => {
    expect(isReady(makeEligible("a"), NO_CONTEXT)).toBe(true);
  });

  it("never lets exit data promote an ungraded route", () => {
    const measuredUngraded = withRouteHealth("a", {
      ...eligibleRouteHealth(),
      percent_of_best: null,
      quick_probe: checkedQuickProbe(OPEN_SLOTS, 10),
    });

    expect(isReady(measuredUngraded, NO_CONTEXT)).toBe(false);
  });
});

describe("isVpnActive", () => {
  it("is true for Connected, Connecting, and Reconnecting", () => {
    expect(isVpnActive("Connected", null)).toBe(true);
    expect(isVpnActive("Connecting", null)).toBe(true);
    expect(isVpnActive("Reconnecting", null)).toBe(true);
  });

  it("is true for Disconnecting only when a target destination is set", () => {
    expect(isVpnActive("Disconnecting", "nodeA")).toBe(true);
    expect(isVpnActive("Disconnecting", null)).toBe(false);
  });

  it("is false for Disconnected and other idle statuses", () => {
    expect(isVpnActive("Disconnected", null)).toBe(false);
    expect(isVpnActive("Disconnected", "nodeA")).toBe(false);
  });
});

describe("sortAlphaDestinations", () => {
  it("places eligible destinations before those with no route health", () => {
    const ready = germanExit("ready");
    const notReady = germanExit("aaaaa");
    const sorted = sortAlphaDestinations(
      [notReady, ready],
      {
        ready: makeEligible("ready"),
        aaaaa: makeUnavailable("aaaaa"),
      },
      NO_CONTEXT,
    );
    expect(sorted[0].id).toBe("ready");
    expect(sorted[1].id).toBe("aaaaa");
  });

  it("places an ungraded route in the tail with the unreachable ones", () => {
    const ungraded = germanExit("aaa-ungraded");
    const ready = germanExit("zzz-ready");
    const sorted = sortAlphaDestinations(
      [ungraded, ready],
      {
        "aaa-ungraded": makeUngraded("aaa-ungraded"),
        "zzz-ready": makeEligible("zzz-ready"),
      },
      NO_CONTEXT,
    );
    expect(sorted.map((d) => d.id)).toEqual(["zzz-ready", "aaa-ungraded"]);
  });

  it("sorts eligible destinations alphabetically within the tier, whatever the percent of best", () => {
    const bravo = germanExit("bravo");
    const alpha = germanExit("alpha");
    const sorted = sortAlphaDestinations(
      [bravo, alpha],
      {
        bravo: makeEligible("bravo", 100),
        alpha: makeEligible("alpha", 10),
      },
      NO_CONTEXT,
    );
    expect(sorted[0].id).toBe("alpha");
    expect(sorted[1].id).toBe("bravo");
  });

  it("sorts non-ready destinations alphabetically within the tier", () => {
    const zeta = germanExit("zeta");
    const mu = germanExit("mu");
    const sorted = sortAlphaDestinations(
      [zeta, mu],
      {
        zeta: makeUnavailable("zeta"),
        mu: makeUnavailable("mu"),
      },
      NO_CONTEXT,
    );
    expect(sorted[0].id).toBe("mu");
    expect(sorted[1].id).toBe("zeta");
  });

  it("orders by the country the list shows, then by label within a country", () => {
    const exitIn = (id: string, country: string) =>
      makeDestination({ id, names: { display_name: country, country } });
    const swiss = exitIn("a-ch", "Switzerland");
    const french = exitIn("z-fr", "France");
    const french2 = exitIn("y-fr", "France");
    const sorted = sortAlphaDestinations(
      [swiss, french, french2],
      {
        "a-ch": makeEligible("a-ch"),
        "z-fr": makeEligible("z-fr"),
        "y-fr": makeEligible("y-fr"),
      },
      NO_CONTEXT,
    );
    expect(sorted.map((d) => d.id)).toEqual(["y-fr", "z-fr", "a-ch"]);
  });
});

const named = (state: DestinationState, country: string) => ({
  ...state,
  destination: makeDestination({
    id: state.destination.id,
    names: { display_name: country, country },
  }),
});

describe("sortByPath — the order of everything that picks", () => {
  const ids = (
    destinations: Record<string, DestinationState>,
    context: RankContext = NO_CONTEXT,
  ) => sortByPath(destinations, context).map((d) => d.id);

  it("orders most path bars first, then ungraded, then the rest", () => {
    expect(ids({
      "a-none": makeUnavailable("a-none"),
      "b-unmeasured": makeUngraded("b-unmeasured"),
      "c-far": makeEligible("c-far", 10),
      "d-behind": makeEligible("d-behind", 40),
      "e-close": makeEligible("e-close", 75),
      "f-best": makeEligible("f-best", 100),
    })).toEqual([
      "f-best",
      "e-close",
      "d-behind",
      "c-far",
      "b-unmeasured",
      "a-none",
    ]);
  });

  it("orders exits of one path grade by name, not by checks or latency", () => {
    expect(ids({
      "a-ch": named(makeMeasured("a-ch", OPEN_SLOTS, 0), "Switzerland"),
      "b-fr": named(makeMeasured("b-fr", OPEN_SLOTS, 2_000), "France"),
      "c-at": named(makeEligible("c-at"), "Austria"),
      "d-be": named(makeNotResponding("d-be"), "Belgium"),
    })).toEqual(["c-at", "d-be", "b-fr", "a-ch"]);
  });

  it("sinks a full exit with the unselectable ones, unless we hold its last slot", () => {
    const destinations = {
      "a-full": makeMeasured("a-full", FULL_SLOTS, 10),
      "b-far": makeEligible("b-far", 10),
      "c-none": makeUnavailable("c-none"),
    };
    expect(ids(destinations)).toEqual(["b-far", "a-full", "c-none"]);
    expect(ids(destinations, liveOn("a-full")))
      .toEqual(["a-full", "b-far", "c-none"]);
  });
});

describe("sortByGrade — the Quality tab, as the bars show it", () => {
  const ids = (
    destinations: Record<string, DestinationState>,
    context: RankContext = NO_CONTEXT,
    now = 0,
  ) => sortByGrade(destinations, context, now).map((d) => d.id);

  it("orders confirmed, then unconfirmed, then blocked, whatever the path", () => {
    expect(ids({
      "a-blocked": makeNotResponding("a-blocked", 100),
      "b-unchecked": makeEligible("b-unchecked", 100),
      "c-checked": makeMeasured("c-checked", OPEN_SLOTS, 100, 10),
    })).toEqual(["c-checked", "b-unchecked", "a-blocked"]);
  });

  it("orders confirmed exits by bars, then path, then latency, then name", () => {
    expect(ids({
      "a-slow": named(makeMeasured("a-slow", OPEN_SLOTS, 250, 100), "Austria"),
      "b-weak": named(makeMeasured("b-weak", OPEN_SLOTS, 100, 70), "Belgium"),
      "c-best": named(makeMeasured("c-best", OPEN_SLOTS, 105, 95), "Chile"),
      "d-fast": named(makeMeasured("d-fast", OPEN_SLOTS, 100, 95), "Denmark"),
      "e-twin": named(makeMeasured("e-twin", OPEN_SLOTS, 100, 95), "Estonia"),
    })).toEqual(["d-fast", "e-twin", "c-best", "b-weak", "a-slow"]);
  });

  it("orders unconfirmed and blocked exits by path, ungraded last", () => {
    expect(ids({
      "a-ungraded": makeUngraded("a-ungraded"),
      "b-weak": makeEligible("b-weak", 40),
      "c-strong": makeEligible("c-strong", 95),
      "d-none": makeUnavailable("d-none"),
      "e-failed-weak": makeNotResponding("e-failed-weak", 40),
      "f-failed-strong": makeNotResponding("f-failed-strong", 95),
    })).toEqual([
      "c-strong",
      "b-weak",
      "a-ungraded",
      "f-failed-strong",
      "e-failed-weak",
      "d-none",
    ]);
  });

  it("drops an exit whose check aged out to unconfirmed", () => {
    const destinations = {
      "a-aged": makeMeasured("a-aged", OPEN_SLOTS, 100, 100),
      "b-fresh": withRouteHealth("b-fresh", {
        ...gradedRouteHealth(10),
        quick_probe: checkedQuickProbe(
          OPEN_SLOTS,
          100,
          QUICK_PROBE_MAX_AGE_MS,
        ),
      }),
    };
    expect(ids(destinations, NO_CONTEXT, QUICK_PROBE_MAX_AGE_MS))
      .toEqual(["b-fresh", "a-aged"]);
  });
});

describe("isSortedByGrade — whether the open list must re-sort", () => {
  const confirmed = (
    bars: 1 | 2 | 3 | 4,
    percentOfBest: number,
  ): RouteGrade => ({
    kind: "confirmed",
    bars,
    percentOfBest,
    rttFactor: 1,
  });

  it("holds an order that still follows tier and bars", () => {
    const grades: Record<string, RouteGrade> = {
      a: confirmed(4, 91),
      b: confirmed(4, 99),
      c: { kind: "unconfirmed", bars: 4, percentOfBest: 100 },
      d: { kind: "blocked" },
    };
    expect(isSortedByGrade(["a", "b", "c", "d"], grades)).toBe(true);
  });

  it("asks for a re-sort once a row outranks the one above it", () => {
    const grades: Record<string, RouteGrade> = {
      a: { kind: "unconfirmed", bars: 4, percentOfBest: 100 },
      b: confirmed(1, 10),
    };
    expect(isSortedByGrade(["a", "b"], grades)).toBe(false);
    expect(
      isSortedByGrade(["b", "a"], { a: confirmed(3, 70), b: confirmed(2, 40) }),
    )
      .toBe(false);
  });

  it("keeps rows of one tier and bar count in place, ungraded last", () => {
    const grades: Record<string, RouteGrade> = {
      a: { kind: "unconfirmed", bars: null, percentOfBest: null },
      b: { kind: "unconfirmed", bars: 1, percentOfBest: 10 },
    };
    expect(isSortedByGrade(["a", "b"], grades)).toBe(false);
    expect(isSortedByGrade(["b", "a"], grades)).toBe(true);
  });
});

describe("modeSwitchReconnectTarget — reconnect after a mode switch", () => {
  const destinations = {
    other: makeEligible("other", 40),
    best: makeEligible("best", 100),
  };

  it("connects to the Auto pick once the service runs the new mode", () => {
    expect(
      modeSwitchReconnectTarget(
        "bootstrap",
        "bootstrap",
        destinations,
        NO_CONTEXT,
      ),
    ).toBe("best");
    expect(
      modeSwitchReconnectTarget("normal", "normal", destinations, NO_CONTEXT),
    ).toBe("best");
  });

  it("waits while the status still shows the old mode", () => {
    expect(
      modeSwitchReconnectTarget(
        "bootstrap",
        "normal",
        destinations,
        NO_CONTEXT,
      ),
    ).toBeNull();
  });

  it("waits until an exit of the new mode is ready", () => {
    const notReady = { slow: makeUngraded("slow") };

    expect(
      modeSwitchReconnectTarget("bootstrap", "bootstrap", notReady, NO_CONTEXT),
    ).toBeNull();
  });

  it("does nothing without a pending switch", () => {
    expect(
      modeSwitchReconnectTarget(null, "bootstrap", destinations, NO_CONTEXT),
    ).toBeNull();
  });
});

describe("modeRequestOutcome — what a mode request leaves behind", () => {
  it("reconnects in the new mode when a session was up", () => {
    expect(modeRequestOutcome("bootstrap", "switching", true, null)).toEqual({
      reconnect: "bootstrap",
      saveSetting: true,
    });
  });

  it("does not connect when no session was up", () => {
    expect(modeRequestOutcome("bootstrap", "switching", false, null))
      .toEqual({ reconnect: null, saveSetting: true });
  });

  it("keeps reconnecting when toggled back before the first switch reconnected", () => {
    // The first switch ended the session, so it no longer looks up.
    expect(
      modeRequestOutcome("normal", "switching", false, "bootstrap"),
    ).toEqual({ reconnect: "normal", saveSetting: true });
  });

  it("does not save the setting when the service cannot run the mode", () => {
    expect(
      modeRequestOutcome("bootstrap", "unavailable", true, null),
    ).toEqual({ reconnect: null, saveSetting: false });
  });

  it("does not save the setting when the request failed", () => {
    expect(modeRequestOutcome("bootstrap", null, true, "normal")).toEqual({
      reconnect: "normal",
      saveSetting: false,
    });
  });

  it("leaves a pending reconnect alone when nothing switched", () => {
    expect(modeRequestOutcome("normal", "unchanged", false, "normal"))
      .toEqual({ reconnect: "normal", saveSetting: true });
  });
});

describe("pickStartupTarget — connect-on-startup pick", () => {
  it("returns the preferred location when it is ready", () => {
    const destinations = {
      best: makeEligible("best", 100),
      pref: makeEligible("pref", 10),
    };

    expect(pickStartupTarget(destinations, "pref", null, NO_CONTEXT)).toBe(
      "pref",
    );
  });

  it("starts where the last session left off, outranking preferred", () => {
    const destinations = {
      last: makeEligible("last", 10),
      pref: makeEligible("pref", 100),
    };

    expect(pickStartupTarget(destinations, "pref", "last", NO_CONTEXT)).toBe(
      "last",
    );
  });

  it("falls back through preferred when the last session's destination is not ready", () => {
    const destinations = {
      last: makeUnavailable("last"),
      pref: makeEligible("pref", 10),
      best: makeEligible("best", 100),
    };

    expect(pickStartupTarget(destinations, "pref", "last", NO_CONTEXT)).toBe(
      "pref",
    );
    expect(pickStartupTarget(destinations, null, "last", NO_CONTEXT)).toBe(
      "best",
    );
  });

  it("falls back to the best graded destination when preferred is not ready", () => {
    const destinations = {
      pref: makeUnavailable("pref"),
      "a-lone": makeEligible("a-lone", 40),
      "z-best": makeEligible("z-best", 100),
    };

    expect(pickStartupTarget(destinations, "pref", null, NO_CONTEXT)).toBe(
      "z-best",
    );
    expect(pickStartupTarget(destinations, null, null, NO_CONTEXT)).toBe(
      "z-best",
    );
  });

  it("ignores a preferred location the daemon has not graded", () => {
    const destinations = {
      pref: makeUngraded("pref"),
      open: makeEligible("open", 10),
    };

    expect(pickStartupTarget(destinations, "pref", null, NO_CONTEXT)).toBe(
      "open",
    );
  });

  it("never picks a destination that cannot take a connection", () => {
    const destinations = {
      ungraded: makeUngraded("ungraded"),
      dead: makeUnavailable("dead"),
    };

    expect(pickStartupTarget(destinations, null, null, NO_CONTEXT)).toBeNull();
    expect(pickStartupTarget({}, null, null, NO_CONTEXT)).toBeNull();
  });
});

describe("destinationLabel", () => {
  it("puts the country after the title", () => {
    const dest = makeDestination({
      names: { title: "Frankfurt-1", country: "Germany" },
    });
    expect(destinationLabel(dest)).toBe("Frankfurt-1 - Germany");
  });

  it("is just the title without a country", () => {
    expect(destinationLabel(makeDestination({ id: "my-exit" }))).toBe(
      "my-exit",
    );
  });
});

describe("destinationSearchText", () => {
  it("appends the description so a search can reach it", () => {
    const dest = makeDestination({
      id: "my-exit",
      names: { country: "Germany", description: "no logs kept" },
    });
    expect(destinationSearchText(dest)).toBe(
      "my-exit - Germany no logs kept #xexit",
    );
  });

  it("is the label and short id when no description was published", () => {
    const dest = makeDestination({ id: "my-exit" });
    expect(destinationSearchText(dest)).toBe("my-exit #xexit");
  });
});

describe("isConfigOnly", () => {
  it("is true only for a destination discovery never saw", () => {
    expect(isConfigOnly(makeDestination({ source: "configured" }))).toBe(true);
    expect(isConfigOnly(makeDestination({ source: "discovered" }))).toBe(false);
    expect(
      isConfigOnly(makeDestination({ source: "configured_and_discovered" })),
    )
      .toBe(false);
  });
});

describe("routeGradeLabel", () => {
  it("names only an ungraded exit; bars speak for the rest", () => {
    expect(
      routeGradeLabel({ kind: "unconfirmed", bars: null, percentOfBest: null }),
    ).toBe("Not measured yet");
    expect(
      routeGradeLabel({ kind: "unconfirmed", bars: 3, percentOfBest: 70 }),
    ).toBe("");
    expect(
      routeGradeLabel({
        kind: "confirmed",
        bars: 1,
        percentOfBest: 10,
        rttFactor: 1,
      }),
    ).toBe("");
    expect(routeGradeLabel({ kind: "blocked" })).toBe("");
  });
});

describe("pickerRows", () => {
  const dests = ["a", "b", "c", "d", "e", "f", "g"].map((id) =>
    makeDestination({ id, names: { title: `Exit ${id}` } })
  );
  const usableExcept = (...unusable: string[]) => (id: string) =>
    !unusable.includes(id);

  it("drops the unusable exits, keeping the order", () => {
    const rows = pickerRows(dests, {
      query: "",
      current: null,
      pinCurrent: false,
      isUsable: usableExcept("c"),
      limit: null,
    });
    expect(rows.map((d) => d.id)).toEqual(["a", "b", "d", "e", "f", "g"]);
  });

  it("leads with a pinned current exit, usable or not, outside the cap", () => {
    const rows = pickerRows(dests, {
      query: "",
      current: dests[3],
      pinCurrent: true,
      isUsable: usableExcept("d"),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["d", "a", "b", "c", "e", "f"]);
  });

  it("lists the current exit only when it matches the search", () => {
    const search = (query: string) =>
      pickerRows(dests, {
        query,
        current: dests[3],
        pinCurrent: true,
        isUsable: usableExcept(),
        limit: 5,
      }).map((d) => d.id);
    expect(search("exit d")).toEqual(["d"]);
    expect(search("exit g")).toEqual(["g"]);
  });

  it("keeps an unpinned current exit in its place, usable or not", () => {
    const rows = pickerRows(dests, {
      query: "",
      current: dests[2],
      pinCurrent: false,
      isUsable: usableExcept("c"),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("leaves out an unpinned current exit past the cap", () => {
    const rows = pickerRows(dests, {
      query: "",
      current: dests[6],
      pinCurrent: false,
      isUsable: usableExcept(),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("pins a current exit missing from the sorted list", () => {
    const outsider = makeDestination({ id: "z", names: { title: "Exit z" } });
    const rows = (pinCurrent: boolean) =>
      pickerRows(dests.slice(0, 2), {
        query: "",
        current: outsider,
        pinCurrent,
        isUsable: usableExcept(),
        limit: null,
      }).map((d) => d.id);
    expect(rows(true)).toEqual(["z", "a", "b"]);
    expect(rows(false)).toEqual(["a", "b"]);
  });

  it("searches an unpinned current exit in its place", () => {
    const rows = pickerRows(dests, {
      query: "exit",
      current: dests[3],
      pinCurrent: false,
      isUsable: usableExcept("d"),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  });

  it("caps the list", () => {
    const rows = pickerRows(dests, {
      query: "",
      current: null,
      pinCurrent: false,
      isUsable: usableExcept(),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("lists every usable exit when they fit under the cap", () => {
    const rows = pickerRows(dests, {
      query: "",
      current: null,
      pinCurrent: false,
      isUsable: usableExcept("a", "b", "c"),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["d", "e", "f", "g"]);
  });

  it("searches every usable exit past the cap", () => {
    const rows = pickerRows(dests, {
      query: "  EXIT G ",
      current: null,
      pinCurrent: false,
      isUsable: usableExcept(),
      limit: 5,
    });
    expect(rows.map((d) => d.id)).toEqual(["g"]);
  });

  it("finds an exit by the short id its row shows", () => {
    const germanTwin = (id: string, short_id: string) =>
      makeDestination({ id, names: { country: "Germany", short_id } });
    const twins = [germanTwin("x", "469Da"), germanTwin("y", "7Fb10")];
    for (const query of ["469da", "#469Da"]) {
      const rows = pickerRows(twins, {
        query,
        current: null,
        pinCurrent: false,
        isUsable: usableExcept(),
        limit: 5,
      });
      expect(rows.map((d) => d.id)).toEqual(["x"]);
    }
  });

  it("never finds an unusable exit", () => {
    const rows = pickerRows(dests, {
      query: "exit c",
      current: null,
      pinCurrent: false,
      isUsable: usableExcept("c"),
      limit: 5,
    });
    expect(rows).toEqual([]);
  });
});

describe("exitSecondaryCountry", () => {
  it("is the country under a configured exit's id", () => {
    const d = makeDestination({
      id: "GVPN-Bootstrap-1-DC-Amsterdam",
      names: { country: "Netherlands" },
    });
    expect(exitSecondaryCountry(d)).toBe("Netherlands");
  });

  it("is absent when the name already is the country", () => {
    const d = makeDestination({
      names: { display_name: "Netherlands", country: "Netherlands" },
    });
    expect(exitSecondaryCountry(d)).toBeNull();
  });
});

describe("quickProbeVerdict — why an exit cannot be picked", () => {
  it("names the phase that keeps the exit from being picked", () => {
    expect(quickProbeVerdict(makeMeasured("a", FULL_SLOTS, 80), NO_CONTEXT, 0))
      .toEqual({ kind: "blocked", reason: "Full" });
    expect(
      quickProbeVerdict(
        withRouteHealth("a", notAllowedRouteHealth()),
        NO_CONTEXT,
        0,
      ),
    ).toEqual({ kind: "blocked", reason: "Connection not allowed" });
  });
});

/** A probe on "a" that has not measured anything yet. */
const OPENING_PROBE: ProbeView = {
  ...probeViewFor("a", OPEN_SLOTS),
  state: "opening",
  versions: null,
  api_version: null,
  ping_rtt: null,
  load: null,
  checked_at: null,
};

describe("quickProbeVerdict — what a list row offers", () => {
  it("is unmeasured until a result lands, a running first quick probe included", () => {
    expect(quickProbeVerdict(makeEligible("a"), NO_CONTEXT, 0).kind).toBe(
      "unmeasured",
    );
    expect(quickProbeVerdict(undefined, NO_CONTEXT, 0).kind).toBe("unmeasured");
    expect(
      quickProbeVerdict(
        makeRechecking("a", OPEN_SLOTS, 80, false),
        NO_CONTEXT,
        0,
      )
        .kind,
    ).toBe("unmeasured");
  });

  it("is probing while the probe measures an exit nothing measured yet", () => {
    const opening = {
      probes: [OPENING_PROBE],
      liveId: null,
    };
    expect(quickProbeVerdict(makeEligible("a"), opening, 0).kind).toBe(
      "probing",
    );
  });

  it("keeps the earlier result's verdict while a re-check runs", () => {
    expect(
      quickProbeVerdict(makeRechecking("a", OPEN_SLOTS, 80), NO_CONTEXT, 0)
        .kind,
    ).toBe("clear");
  });

  it("is clear once a quick probe found a free slot and our API version", () => {
    expect(
      quickProbeVerdict(makeMeasured("a", OPEN_SLOTS, 80), NO_CONTEXT, 0).kind,
    ).toBe("clear");
  });

  it("blocks a full exit, unless it is the one we are on", () => {
    const full = makeMeasured("a", FULL_SLOTS, 80);
    expect(quickProbeVerdict(full, NO_CONTEXT, 0)).toEqual({
      kind: "blocked",
      reason: "Full",
    });
    expect(quickProbeVerdict(full, liveOn("a"), 0).kind).toBe("clear");
  });

  it("blocks an exit without our API version", () => {
    const state = makeMeasured("a", OPEN_SLOTS, 80);
    const quick = state.route_health!.quick_probe!;
    const incompatible = withRouteHealth("a", {
      ...state.route_health!,
      quick_probe: quick.type === "checked"
        ? { ...quick, api_version: null }
        : quick,
    });
    expect(quickProbeVerdict(incompatible, NO_CONTEXT, 0)).toEqual({
      kind: "blocked",
      reason: "Incompatible server version",
    });
  });

  it("blocks a failed quick probe, unless the probe on the exit answered after it", () => {
    const failed = withRouteHealth("a", {
      ...eligibleRouteHealth(),
      quick_probe: { type: "failed", checked_at: 0, error: "timeout" },
    });
    expect(quickProbeVerdict(failed, NO_CONTEXT, 0)).toEqual({
      kind: "blocked",
      reason: "Not responding",
    });
    const probed = { probes: [probeViewFor("a", OPEN_SLOTS)], liveId: null };
    expect(quickProbeVerdict(failed, probed, 0).kind).toBe("clear");
    const reopening = {
      probes: [{
        ...probeViewFor("a", OPEN_SLOTS),
        state: "reopening" as const,
      }],
      liveId: null,
    };
    expect(quickProbeVerdict(failed, reopening, 0).kind).toBe("clear");
    const silent = {
      probes: [{
        ...probeViewFor("a", OPEN_SLOTS),
        state: "opening" as const,
        checked_at: null,
      }],
      liveId: null,
    };
    expect(quickProbeVerdict(failed, silent, 0).kind).toBe("blocked");
    const laterFailure = withRouteHealth("a", {
      ...eligibleRouteHealth(),
      quick_probe: { type: "failed", checked_at: 5, error: "timeout" },
    });
    expect(quickProbeVerdict(laterFailure, probed, 0).kind).toBe("blocked");
  });

  it("blocks an exit whose probe fails, over an earlier successful check", () => {
    const failing = withRouteHealth("a", {
      ...eligibleRouteHealth(),
      state: { type: "check_failed", error: "timeout" },
      quick_probe: checkedQuickProbe(OPEN_SLOTS, 100),
    });
    expect(quickProbeVerdict(failing, NO_CONTEXT, 0)).toEqual({
      kind: "blocked",
      reason: "Not responding",
    });
  });

  it("blocks a phase the service refuses or cannot route", () => {
    expect(
      quickProbeVerdict(
        withRouteHealth("a", notAllowedRouteHealth()),
        NO_CONTEXT,
        0,
      ),
    ).toEqual({ kind: "blocked", reason: "Connection not allowed" });
    expect(
      quickProbeVerdict(
        withRouteHealth("a", noPathRouteHealth()),
        NO_CONTEXT,
        0,
      ),
    ).toEqual({ kind: "blocked", reason: "No route" });
  });
});

describe("cardConnectBlocker — the card's Connect", () => {
  const ready = { probes: [probeViewFor("a", OPEN_SLOTS)], liveId: null };
  const opening = {
    probes: [OPENING_PROBE],
    liveId: null,
  };

  it("waits until a probe or a quick probe has measured the exit", () => {
    expect(cardConnectBlocker(makeEligible("a"), NO_CONTEXT, 0)).toBe(
      "Not checked yet",
    );
    expect(cardConnectBlocker(makeEligible("a"), opening, 0)).toBe(
      "Connecting to the exit",
    );
    expect(cardConnectBlocker(makeEligible("a"), ready, 0)).toBe(null);
    expect(cardConnectBlocker(makeMeasured("a"), opening, 0)).toBe(null);
  });

  it("names the route step before any probe", () => {
    expect(cardConnectBlocker(undefined, NO_CONTEXT, 0)).toBe(
      "Waiting for route information",
    );
    const unwalked = withRouteHealth("a", {
      ...noPathRouteHealth(),
      walked_at: null,
    });
    expect(cardConnectBlocker(unwalked, NO_CONTEXT, 0)).toBe(
      "Looking for a route to this location",
    );
  });

  it("names the first check the probe still owes", () => {
    const probing = (fields: Partial<ProbeView>) => ({
      probes: [{ ...OPENING_PROBE, state: "checking" as const, ...fields }],
      liveId: null,
    });
    const reopening = probing({ state: "reopening" });
    const ready = probeViewFor("a", OPEN_SLOTS);
    const eligible = makeEligible("a");

    expect(cardConnectBlocker(eligible, reopening, 0)).toBe(
      "Reconnecting to the exit",
    );
    expect(cardConnectBlocker(eligible, probing({}), 0)).toBe(
      "Waiting for the exit's version",
    );
    expect(
      cardConnectBlocker(eligible, probing({ versions: ready.versions }), 0),
    ).toBe("Measuring latency");
    expect(
      cardConnectBlocker(
        eligible,
        probing({ versions: ready.versions, ping_rtt: 40, checked_at: 1 }),
        0,
      ),
    ).toBe("Waiting for the exit's free slots");
  });

  it("keeps Connect while a re-check runs over an earlier result", () => {
    expect(cardConnectBlocker(makeRechecking("a"), opening, 0)).toBe(null);
    expect(
      cardConnectBlocker(
        makeRechecking("a", OPEN_SLOTS, 100, false),
        opening,
        0,
      ),
    )
      .toBe("Connecting to the exit");
  });

  it("names what blocks the exit before the probe matters", () => {
    expect(
      cardConnectBlocker(withRouteHealth("a", noPathRouteHealth()), ready, 0),
    ).toBe("No route");
  });
});

describe("forgetStaleQuickProbe — the list's five-minute horizon", () => {
  const at = (state: DestinationState | undefined) =>
    state?.route_health?.quick_probe ?? null;

  it("drops a result past the horizon and keeps a younger one", () => {
    // makeMeasured checks at 0
    const measured = makeMeasured("a");
    expect(at(forgetStaleQuickProbe(measured, QUICK_PROBE_MAX_AGE_MS - 1)))
      .not.toBe(null);
    expect(at(forgetStaleQuickProbe(measured, QUICK_PROBE_MAX_AGE_MS)))
      .toBe(null);
  });

  it("keeps a running check but forgets its stale last result", () => {
    const rechecking = makeRechecking("a");
    const kept = at(forgetStaleQuickProbe(rechecking, QUICK_PROBE_MAX_AGE_MS));
    expect(kept?.type).toBe("checking");
    expect(kept?.type === "checking" ? kept.last : "missing").toBe(null);
  });

  it("turns an old success back into Check, on the list and the card alike", () => {
    const measured = makeMeasured("a");
    const now = QUICK_PROBE_MAX_AGE_MS;
    expect(quickProbeVerdict(measured, NO_CONTEXT, now).kind).toBe(
      "unmeasured",
    );
    expect(cardConnectBlocker(measured, NO_CONTEXT, now)).toBe(
      "Not checked yet",
    );
  });
});
