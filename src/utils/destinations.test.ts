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
  formatRouteHealthPhase,
  freeSlots,
  getExitData,
  isChecked,
  isConfigOnly,
  isReadyForDisplay,
  isSelectable,
  isSortedByGrade,
  isVpnActive,
  modeRequestOutcome,
  modeSwitchReconnectTarget,
  NO_CONTEXT,
  pickerRows,
  pickStartupTarget,
  quickProbeVerdict,
  type RankContext,
  rankedStates,
  type RouteGrade,
  routeGrades,
  sortAlphaDestinations,
} from "./destinations.ts";
import {
  checkedQuickProbe,
  eligibleRouteHealth,
  makeDestination,
  noPathRouteHealth,
  notAllowedRouteHealth,
  probeViewFor,
  qualityFixture,
  scoredRouteHealth,
  unscoredRouteHealth,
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

/** Scored by the daemon, not checked yet. */
function makeEligible(id: string, score = 80): DestinationState {
  return withRouteHealth(id, scoredRouteHealth(score));
}

const OPEN_SLOTS: Slots = { total: 8, available: 6, connected: 2 };

/** Scored and checked: a quick probe measured the exit's round trip. */
function makeMeasured(
  id: string,
  score = 80,
  rtt = 100,
): DestinationState {
  return withRouteHealth(id, {
    ...scoredRouteHealth(score, true),
    quick_probe: checkedQuickProbe(OPEN_SLOTS, rtt),
  });
}

/** A kept check's phase: the daemon gives it no score. */
function makeGated(
  id: string,
  state: RouteHealthView["state"],
): DestinationState {
  return withRouteHealth(id, unscoredRouteHealth(state));
}

function liveOn(liveId: string | null): RankContext {
  return { probes: [], liveId };
}

function makeUnavailable(id: string): DestinationState {
  return withRouteHealth(id, null);
}

/** The status slice ranking reads: the daemon's order and the states by id. */
function inOrder(...states: DestinationState[]) {
  return {
    availableDestinations: states.map((s) => s.destination),
    destinations: Object.fromEntries(
      states.map((s) => [s.destination.id, s]),
    ),
  };
}

describe("isSelectable — what the user may pick", () => {
  it("accepts every exit the daemon scored, checked or not", () => {
    expect(isSelectable(makeEligible("a"), NO_CONTEXT)).toBe(true);
    expect(isSelectable(makeMeasured("a"), NO_CONTEXT)).toBe(true);
    const probing = withRouteHealth("a", {
      ...scoredRouteHealth(),
      state: { type: "probing" },
    });
    expect(isSelectable(probing, NO_CONTEXT)).toBe(true);
  });

  it("rejects a kept failed, incompatible or full check, which carries no score", () => {
    const phases: RouteHealthView["state"][] = [
      { type: "check_failed", error: "timeout" },
      { type: "incompatible", offered: ["v0"] },
      { type: "full" },
    ];
    for (const phase of phases) {
      expect(isSelectable(makeGated("a", phase), NO_CONTEXT)).toBe(false);
    }
  });

  it("keeps our own exit selectable when it reads full", () => {
    const full = makeGated("a", { type: "full" });
    expect(isSelectable(full, liveOn("a"))).toBe(true);
    expect(isSelectable(full, liveOn("b"))).toBe(false);
  });

  it("rejects what the daemon would not connect to", () => {
    expect(isSelectable(withRouteHealth("a", noPathRouteHealth()), NO_CONTEXT))
      .toBe(false);
    expect(
      isSelectable(withRouteHealth("a", notAllowedRouteHealth()), NO_CONTEXT),
    ).toBe(false);
    expect(isSelectable(makeUnavailable("a"), NO_CONTEXT)).toBe(false);
    expect(isSelectable(undefined, NO_CONTEXT)).toBe(false);
  });

  it("ignores slots the app could count itself", () => {
    const measuredFull = withRouteHealth("a", {
      ...scoredRouteHealth(80, true),
      quick_probe: checkedQuickProbe({ total: 4, available: 0, connected: 4 }),
    });
    expect(isSelectable(measuredFull, NO_CONTEXT)).toBe(true);
  });
});

describe("isReadyForDisplay — what the list may present as usable", () => {
  it("passes the live destination through whatever its health says", () => {
    expect(isReadyForDisplay(makeUnavailable("a"), liveOn("a"))).toBe(true);
  });

  it("otherwise agrees with isSelectable", () => {
    expect(isReadyForDisplay(makeEligible("a"), NO_CONTEXT)).toBe(true);
    expect(isReadyForDisplay(makeUnavailable("a"), NO_CONTEXT)).toBe(false);
    expect(isReadyForDisplay(undefined, NO_CONTEXT)).toBe(false);
  });
});

describe("isChecked — the score includes a measured round trip", () => {
  it("reads the score's status_rtt_ms input, not the quick probe", () => {
    expect(isChecked(makeEligible("a"))).toBe(false);
    expect(isChecked(makeMeasured("a"))).toBe(true);
    const agedOut = withRouteHealth("a", {
      ...scoredRouteHealth(80, false),
      quick_probe: checkedQuickProbe(OPEN_SLOTS),
    });
    expect(isChecked(agedOut)).toBe(false);
  });

  it("is false without a score", () => {
    expect(isChecked(makeGated("a", { type: "full" }))).toBe(false);
    expect(isChecked(makeUnavailable("a"))).toBe(false);
    expect(isChecked(undefined)).toBe(false);
  });
});

function gradeOf(state: DestinationState): RouteGrade {
  return routeGrades({ [state.destination.id]: state })[
    state.destination.id
  ];
}

const barsOf = (grade: RouteGrade) =>
  grade.kind === "blocked" ? null : grade.bars;

describe("routeGrades — the daemon's score as bars", () => {
  it("cuts bars at 80, 60 and 40", () => {
    expect(barsOf(gradeOf(makeMeasured("a", 100)))).toBe(4);
    expect(barsOf(gradeOf(makeMeasured("a", 80)))).toBe(4);
    expect(barsOf(gradeOf(makeMeasured("a", 79)))).toBe(3);
    expect(barsOf(gradeOf(makeMeasured("a", 60)))).toBe(3);
    expect(barsOf(gradeOf(makeMeasured("a", 59)))).toBe(2);
    expect(barsOf(gradeOf(makeMeasured("a", 40)))).toBe(2);
    expect(barsOf(gradeOf(makeMeasured("a", 39)))).toBe(1);
    expect(barsOf(gradeOf(makeMeasured("a", 0)))).toBe(1);
  });

  it("confirms a checked exit and leaves an unchecked one outlined, same bars", () => {
    expect(gradeOf(makeMeasured("a", 65))).toEqual({
      kind: "confirmed",
      bars: 3,
      quality: qualityFixture(65, true),
    });
    expect(gradeOf(makeEligible("a", 65))).toEqual({
      kind: "unconfirmed",
      bars: 3,
      quality: qualityFixture(65, false),
    });
  });

  it("does not move one exit's bars when another exit appears", () => {
    const alone = routeGrades({ a: makeMeasured("a", 70) });
    const withFaster = routeGrades({
      a: makeMeasured("a", 70, 900),
      b: makeMeasured("b", 95, 20),
    });
    expect(barsOf(withFaster.a)).toBe(barsOf(alone.a));
  });

  it("blocks every exit without a score", () => {
    expect(gradeOf(makeGated("a", { type: "check_failed", error: "x" })))
      .toEqual({ kind: "blocked" });
    expect(gradeOf(withRouteHealth("a", noPathRouteHealth()))).toEqual({
      kind: "blocked",
    });
    expect(gradeOf(makeUnavailable("a"))).toEqual({ kind: "blocked" });
  });

  it("blocks a full exit, ours included: it has no score to draw", () => {
    expect(gradeOf(makeGated("a", { type: "full" }))).toEqual({
      kind: "blocked",
    });
  });
});

describe("getExitData — slots and latency measured on the exit", () => {
  it("is null while nothing measured the exit", () => {
    expect(getExitData(makeEligible("a"), [])).toBe(null);
  });

  it("reads a checked quick probe", () => {
    const data = getExitData(makeMeasured("a", 80, 80), []);

    expect(data?.slots).toEqual(OPEN_SLOTS);
    expect(data?.rtt).toBe(80);
  });

  it("takes whichever of probe and quick probe measured last", () => {
    const probe = (checkedAt: number) =>
      probeViewFor("a", OPEN_SLOTS, 40, checkedAt);
    // makeMeasured checks at 0
    const quick = makeMeasured("a", 80, 80);

    expect(getExitData(quick, [probe(1)])?.rtt).toBe(40);
    const newerQuick = withRouteHealth("a", {
      ...scoredRouteHealth(80, true),
      quick_probe: checkedQuickProbe(OPEN_SLOTS, 80, 2),
    });
    expect(getExitData(newerQuick, [probe(1)])?.rtt).toBe(80);
  });

  it("keeps the result a running re-check refreshes", () => {
    const rechecking = withRouteHealth("a", {
      ...makeMeasured("a", 80, 80).route_health!,
      quick_probing_since: 5,
    });
    expect(getExitData(rechecking, [])?.rtt).toBe(80);
  });
});

describe("freeSlots — our own session must not count against us", () => {
  it("is null without exit data", () => {
    expect(freeSlots(makeEligible("a"), NO_CONTEXT)).toBe(null);
  });

  it("gives the slot we occupy back to the destination we are on", () => {
    const full = withRouteHealth("a", {
      ...scoredRouteHealth(80, true),
      quick_probe: checkedQuickProbe({ total: 4, available: 0, connected: 4 }),
    });

    expect(freeSlots(full, NO_CONTEXT)).toBe(0);
    expect(freeSlots(full, liveOn("a"))).toBe(1);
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

  it("sorts eligible destinations alphabetically within the tier, whatever the score", () => {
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

describe("rankedStates — the daemon's order", () => {
  it("follows the status list, not the score or the record's key order", () => {
    const status = inOrder(
      makeEligible("b", 40),
      makeMeasured("a", 90),
      makeUnavailable("c"),
    );
    status.destinations = {
      c: status.destinations.c,
      a: status.destinations.a,
      b: status.destinations.b,
    };
    expect(rankedStates(status).map((s) => s.destination.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });

  it("skips an offered id whose state is missing", () => {
    const status = inOrder(makeEligible("a"));
    status.availableDestinations.push(germanExit("ghost"));
    expect(rankedStates(status).map((s) => s.destination.id)).toEqual(["a"]);
  });
});

describe("isSortedByGrade — whether the open list must re-sort", () => {
  const scored = (bars: 1 | 2 | 3 | 4, checked = true): RouteGrade => ({
    kind: checked ? "confirmed" : "unconfirmed",
    bars,
    quality: qualityFixture(bars * 20, checked),
  });

  it("holds an order that still falls by bars, blocked last", () => {
    const grades: Record<string, RouteGrade> = {
      a: scored(4),
      b: scored(4, false),
      c: scored(2),
      d: { kind: "blocked" },
    };
    expect(isSortedByGrade(["a", "b", "c", "d"], grades)).toBe(true);
  });

  it("does not split checked from unchecked within one bar count", () => {
    const grades = { a: scored(3, false), b: scored(3) };
    expect(isSortedByGrade(["a", "b"], grades)).toBe(true);
  });

  it("asks for a re-sort once a row has more bars than the one above it", () => {
    expect(isSortedByGrade(["a", "b"], { a: scored(2), b: scored(3) }))
      .toBe(false);
    expect(
      isSortedByGrade(["a", "b"], { a: { kind: "blocked" }, b: scored(1) }),
    ).toBe(false);
  });
});

describe("modeSwitchReconnectTarget — reconnect after a mode switch", () => {
  const status = inOrder(makeEligible("best", 90), makeEligible("other", 40));

  it("connects to the daemon's top exit once the service runs the new mode", () => {
    expect(
      modeSwitchReconnectTarget("bootstrap", "bootstrap", status, NO_CONTEXT),
    ).toBe("best");
    expect(modeSwitchReconnectTarget("normal", "normal", status, NO_CONTEXT))
      .toBe("best");
  });

  it("waits while the status still shows the old mode", () => {
    expect(
      modeSwitchReconnectTarget("bootstrap", "normal", status, NO_CONTEXT),
    ).toBeNull();
  });

  it("waits until an exit of the new mode is selectable", () => {
    const nothing = inOrder(withRouteHealth("slow", noPathRouteHealth()));
    expect(
      modeSwitchReconnectTarget("bootstrap", "bootstrap", nothing, NO_CONTEXT),
    ).toBeNull();
  });

  it("does nothing without a pending switch", () => {
    expect(modeSwitchReconnectTarget(null, "bootstrap", status, NO_CONTEXT))
      .toBeNull();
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
  it("returns the preferred location when it is selectable", () => {
    const status = inOrder(makeEligible("best", 90), makeEligible("pref", 10));
    expect(pickStartupTarget(status, "pref", null, NO_CONTEXT)).toBe("pref");
  });

  it("starts where the last session left off, outranking preferred", () => {
    const status = inOrder(makeEligible("pref", 90), makeEligible("last", 10));
    expect(pickStartupTarget(status, "pref", "last", NO_CONTEXT)).toBe("last");
  });

  it("falls back through preferred to the daemon's first selectable exit", () => {
    const status = inOrder(
      makeUnavailable("last"),
      withRouteHealth("gone", noPathRouteHealth()),
      makeEligible("first", 30),
      makeEligible("pref", 10),
      makeEligible("higher-but-later", 95),
    );
    expect(pickStartupTarget(status, "pref", "last", NO_CONTEXT)).toBe("pref");
    expect(pickStartupTarget(status, null, "last", NO_CONTEXT)).toBe("first");
  });

  it("skips a preferred location whose last check failed", () => {
    const status = inOrder(
      makeGated("pref", { type: "check_failed", error: "timeout" }),
      makeEligible("open", 10),
    );
    expect(pickStartupTarget(status, "pref", null, NO_CONTEXT)).toBe("open");
  });

  it("never picks a destination that cannot take a connection", () => {
    const status = inOrder(
      makeGated("full", { type: "full" }),
      makeUnavailable("dead"),
    );
    expect(pickStartupTarget(status, null, null, NO_CONTEXT)).toBeNull();
    expect(pickStartupTarget(inOrder(), null, null, NO_CONTEXT)).toBeNull();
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
  it("is unmeasured until the score includes a check, a running first quick probe included", () => {
    expect(quickProbeVerdict(makeEligible("a"), NO_CONTEXT).kind).toBe(
      "unmeasured",
    );
    expect(quickProbeVerdict(undefined, NO_CONTEXT).kind).toBe("unmeasured");
    const firstCheck = withRouteHealth("a", {
      ...scoredRouteHealth(),
      quick_probing_since: 5,
    });
    expect(quickProbeVerdict(firstCheck, NO_CONTEXT).kind).toBe("unmeasured");
  });

  it("is probing while a probe opens on an unchecked exit", () => {
    const opening = { probes: [OPENING_PROBE], liveId: null };
    expect(quickProbeVerdict(makeEligible("a"), opening).kind).toBe("probing");
  });

  it("is clear once the score includes a check", () => {
    expect(quickProbeVerdict(makeMeasured("a"), NO_CONTEXT).kind).toBe(
      "clear",
    );
  });

  it("keeps clear while a re-check runs", () => {
    const rechecking = withRouteHealth("a", {
      ...makeMeasured("a").route_health!,
      quick_probing_since: 5,
    });
    expect(quickProbeVerdict(rechecking, NO_CONTEXT).kind).toBe("clear");
  });

  it("reads a failed check from the daemon's phase, whatever probe answered", () => {
    const failing = withRouteHealth("a", {
      ...unscoredRouteHealth({ type: "check_failed", error: "timeout" }),
      quick_probe: checkedQuickProbe(OPEN_SLOTS),
    });
    const probed = {
      probes: [probeViewFor("a", OPEN_SLOTS, 40, 9)],
      liveId: null,
    };
    expect(quickProbeVerdict(failing, NO_CONTEXT)).toEqual({
      kind: "blocked",
      reason: "Not responding",
    });
    expect(quickProbeVerdict(failing, probed).kind).toBe("blocked");
  });

  it("does not block a scored exit on a failed quick probe the daemon no longer gates on", () => {
    const recovered = withRouteHealth("a", {
      ...scoredRouteHealth(80, true),
      quick_probe: { type: "failed", checked_at: 0, error: "timeout" },
    });
    expect(quickProbeVerdict(recovered, NO_CONTEXT).kind).toBe("clear");
  });

  it("names an incompatible or full exit from its phase", () => {
    expect(
      quickProbeVerdict(
        makeGated("a", { type: "incompatible", offered: ["v0"] }),
        NO_CONTEXT,
      ),
    ).toEqual({ kind: "blocked", reason: "Incompatible server version" });
    expect(quickProbeVerdict(makeGated("a", { type: "full" }), NO_CONTEXT))
      .toEqual({ kind: "blocked", reason: "Full" });
  });

  it("blocks a phase the service refuses or cannot route", () => {
    expect(
      quickProbeVerdict(
        withRouteHealth("a", notAllowedRouteHealth()),
        NO_CONTEXT,
      ),
    ).toEqual({ kind: "blocked", reason: "Connection not allowed" });
    expect(
      quickProbeVerdict(withRouteHealth("a", noPathRouteHealth()), NO_CONTEXT),
    ).toEqual({ kind: "blocked", reason: "No route" });
  });
});

describe("cardConnectBlocker — the card's Connect", () => {
  const opening = { probes: [OPENING_PROBE], liveId: null };

  it("waits until the score includes a check", () => {
    expect(cardConnectBlocker(makeEligible("a"), NO_CONTEXT)).toBe(
      "Not checked yet",
    );
    expect(cardConnectBlocker(makeEligible("a"), opening)).toBe(
      "Connecting to the exit",
    );
    expect(cardConnectBlocker(makeMeasured("a"), opening)).toBe(null);
  });

  it("names the route step before any probe", () => {
    expect(cardConnectBlocker(undefined, NO_CONTEXT)).toBe(
      "Waiting for route information",
    );
    const unwalked = withRouteHealth("a", {
      ...noPathRouteHealth(),
      walked_at: null,
    });
    expect(cardConnectBlocker(unwalked, NO_CONTEXT)).toBe(
      "Looking for a route to this location",
    );
  });

  it("names the probe's reconnect", () => {
    const reopening = {
      probes: [{ ...OPENING_PROBE, state: "reopening" as const }],
      liveId: null,
    };
    expect(cardConnectBlocker(makeEligible("a"), reopening)).toBe(
      "Reconnecting to the exit",
    );
  });

  it("names what blocks the exit before the probe matters", () => {
    const ready = { probes: [probeViewFor("a", OPEN_SLOTS)], liveId: null };
    expect(cardConnectBlocker(withRouteHealth("a", noPathRouteHealth()), ready))
      .toBe("No route");
  });
});

describe("formatRouteHealthPhase — one label per route state", () => {
  const label = (health: RouteHealthView) =>
    formatRouteHealthPhase(health.state, health.walked_at);

  it("names any scored route ready, whatever its score", () => {
    expect(label(eligibleRouteHealth())).toBe(
      "Ready to connect",
    );
    expect(label(scoredRouteHealth(10))).toBe(
      "Ready to connect",
    );
  });

  it("leaves fullness to the daemon's phase", () => {
    expect(label(unscoredRouteHealth({ type: "full" })))
      .toBe("Full");
  });

  it("names the missing route and the unrecoverable reason", () => {
    expect(label(noPathRouteHealth())).toBe("No route");
    expect(label(notAllowedRouteHealth())).toBe(
      "Connection not allowed",
    );
    const incompatible = {
      ...notAllowedRouteHealth(),
      state: { type: "incompatible" as const, offered: ["v9"] },
    };
    expect(label(incompatible)).toBe(
      "Incompatible server version",
    );
  });

  it("is still checking before the first walk", () => {
    expect(
      label({ ...noPathRouteHealth(), walked_at: null }),
    ).toBe("Checking…");
  });

  it("says no route only once a walk came back empty", () => {
    expect(label(noPathRouteHealth())).toBe("No route");
  });
});
