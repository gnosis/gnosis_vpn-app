import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  connectionDestination,
  type Destination,
  type DestinationState,
} from "@src/services/vpnService.ts";
import {
  AUTO_SEARCH_INTERVAL_MS,
  autoCandidate,
  cardPhase,
  createDestinationMode,
  type DestinationMode,
  type DestinationModeHandle,
  type DestinationModeSettings,
  effectiveActive,
  type ModeAppState,
  STATUS_POLL_MS,
  SWITCH_COUNTDOWN_MS,
  type UserInputEvent,
} from "./destinationMode.ts";
import { QUICK_PROBE_TIMEOUT_MS } from "./quickProbeScheduler.ts";
import {
  checkedQuickProbe,
  gradedRouteHealth,
  makeDestination,
  probeViewFor,
} from "@src/testing/destinations.ts";

// Derived from docs/destinationMode.md — where spec and implementation disagree, the spec wins and the case is expected to fail.

const BASE_DESTINATION: Destination = makeDestination({
  id: "a",
  address: "0x1234",
  geo: { country: "de", source: { type: "announced_ip" } },
});

function makeEligible(id: string, percentOfBest = 100): DestinationState {
  return {
    destination: { ...BASE_DESTINATION, id },
    route_health: gradedRouteHealth(percentOfBest),
  };
}

/** Routable but not yet graded by the daemon — not ready, per the spec's eligibility rule. */
function makeUngraded(id: string): DestinationState {
  return {
    destination: { ...BASE_DESTINATION, id },
    route_health: { ...gradedRouteHealth(), percent_of_best: null },
  };
}

function makeUnavailable(id: string): DestinationState {
  return { destination: { ...BASE_DESTINATION, id }, route_health: null };
}

function statusFor(
  destinations: Record<string, DestinationState>,
  recent: string[] = [],
): ModeAppState {
  return {
    availableDestinations: Object.values(destinations).map((d) =>
      d.destination
    ),
    destinations,
    connection: { type: "disconnected" },
    probes: [],
    recent,
  };
}

function connectedTo(
  id: string,
  destinations: Record<string, DestinationState>,
): ModeAppState {
  return {
    ...statusFor(destinations),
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

function connectingTo(
  id: string,
  destinations: Record<string, DestinationState>,
): ModeAppState {
  return {
    ...statusFor(destinations),
    connection: {
      type: "connecting",
      destination: id,
      since: 0,
      step: "checking_exit",
      issue: null,
      pix: null,
    },
  };
}

function setup(settings: Partial<DestinationModeSettings> = {}) {
  return createDestinationMode({
    preferredLocation: null,
    ...settings,
  });
}

/** The five invariants from docs/destinationMode.md — they must hold after every transition. */
function expectInvariants(model: DestinationMode): void {
  const { active, mode } = model;
  const pending = mode.mode === "auto" ? mode.pending : null;

  if (pending !== null) {
    expect(pending.candidateId, "1: candidate is not active").not.toBe(active);
  }
  if (mode.mode === "selected") {
    expect(active, "2: selected implies an active destination").not.toBeNull();
  }
  if (pending !== null) {
    expect(model.listOpen, "3: no pending while suspended").toBe(false);
    expect(model.confirming, "3: no pending while suspended").toBe(false);
    expect(active, "4: nothing to switch away from without an active one")
      .not.toBeNull();
  }
  if (mode.mode === "live") {
    expect(active, "5: live implies an active destination").not.toBeNull();
  }
}

/** Applies a status update and re-checks the invariants, plus the baseline: nothing points past what is offered. */
function step(handle: DestinationModeHandle, status: ModeAppState): void {
  handle.applyStatusUpdate(status);
  expectInvariants(handle.model);
  const offered = new Set(status.availableDestinations.map((d) => d.id));
  const { active, mode } = handle.model;
  // the service always offers the live destination; a test may not
  if (active !== null && active !== connectionDestination(status.connection)) {
    expect(offered.has(active), `active ${active} is offered`).toBe(true);
  }
  if (mode.mode === "auto" && mode.pending !== null) {
    expect(offered.has(mode.pending.candidateId), "the candidate is offered")
      .toBe(true);
  }
}

/** Same, for user input — the invariants hold after every transition, not just status updates. */
function input(
  handle: DestinationModeHandle,
  event: UserInputEvent,
): void {
  handle.applyUserInput(event);
  expectInvariants(handle.model);
}

/** A pick from the list that does not connect. */
function pick(handle: DestinationModeHandle, id: string): void {
  input(handle, { type: "listOpened" });
  input(handle, { type: "listClosed", picked: id });
}

const OPEN_SLOTS = { total: 4, available: 2, connected: 2 };

/** The card's probe on `active` pings in `cardRtt`; `candidate` has a fresh quick probe of `candidateRtt`. */
function searchStatus(
  destinations: Record<string, DestinationState>,
  active: string,
  candidate: string,
  candidateRtt = 50,
  cardRtt = 200,
): ModeAppState {
  const measured = destinations[candidate];
  const withQuickProbe: DestinationState = {
    ...measured,
    route_health: {
      ...measured.route_health!,
      quick_probe: checkedQuickProbe(OPEN_SLOTS, candidateRtt, Date.now()),
    },
  };
  return {
    ...statusFor({ ...destinations, [candidate]: withQuickProbe }),
    probes: [probeViewFor(active, OPEN_SLOTS, cardRtt)],
  };
}

/** Lets the card's exit settle for a search interval, then has the search find `candidate` faster. */
function armSearch(
  handle: DestinationModeHandle,
  destinations: Record<string, DestinationState>,
  active: string,
  candidate: string,
): void {
  vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);
  step(handle, searchStatus(destinations, active, candidate));
}

const UK_USA = {
  uk: makeEligible("uk", 40),
  usa: makeEligible("usa", 100),
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("effectiveActive — the one reader of what we are on", () => {
  it("stays on the active destination until the countdown ends", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    expect(handle.model.active).toBe("uk");
    expect(effectiveActive(handle.model, Date.now())).toBe("uk");
    expect(effectiveActive(handle.model, Date.now() + SWITCH_COUNTDOWN_MS - 1))
      .toBe("uk");
  });

  it("reports the candidate from the deadline, before the commit timer has run", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    const deadline = Date.now() + SWITCH_COUNTDOWN_MS;
    expect(effectiveActive(handle.model, deadline)).toBe("usa");
    expect(handle.model.active, "the store has not committed yet").toBe("uk");
  });

  it("falls back to active for a pending gone stale by more than one poll", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    const wayPast = Date.now() + SWITCH_COUNTDOWN_MS + STATUS_POLL_MS + 1;
    expect(effectiveActive(handle.model, wayPast)).toBe("uk");
  });
});

describe("statusUpdate — baseline", () => {
  it("prunes active to what the backend still offers", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    expect(handle.model.active).toBe("usa");

    step(handle, statusFor({ fr: makeEligible("fr", 75) }));

    expect(handle.model.active).toBe("fr");
  });

  it("disarms a candidate that is no longer offered", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    vi.setSystemTime(Date.now() + 1_000);
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        fr: makeEligible("fr", 100),
      }),
    );

    // a successor waits for a search round of its own
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });
});

describe("statusUpdate — live", () => {
  it("takes priority over an armed countdown", async () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });

    step(handle, connectingTo("uk", UK_USA));

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });

    await vi.advanceTimersByTimeAsync(SWITCH_COUNTDOWN_MS);
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
    expect(handle.model.active, "the candidate never committed").toBe("uk");
  });

  it("takes the live destination even when the prune removed it", () => {
    const handle = setup();

    step(handle, connectedTo("gone", { uk: makeEligible("uk", 40) }));

    expect(handle.model.active).toBe("gone");
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
  });

  it("remembers that a connection reported over a selection is the user's", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    step(handle, connectedTo("uk", UK_USA));

    expect(handle.model.mode).toEqual({ mode: "live", auto: false });
  });

  it("closes an open list, since we did not start this connection from it", () => {
    const handle = setup();
    const destinations = { uk: makeEligible("uk", 40) };
    step(handle, statusFor(destinations));

    input(handle, { type: "listOpened" });
    expect(handle.model.listOpen).toBe(true);

    step(handle, connectedTo("uk", destinations));

    expect(handle.model.listOpen).toBe(false);
  });

  it("keeps a list opened while connecting open across polls", () => {
    const handle = setup();
    const destinations = { uk: makeEligible("uk", 40) };
    step(handle, connectingTo("uk", destinations));

    input(handle, { type: "listOpened" });
    step(handle, connectingTo("uk", destinations));

    expect(
      handle.model.listOpen,
      "the user opened it over live; polls must not close it",
    )
      .toBe(true);
  });

  it("keeps a list opened while connected open across polls", () => {
    const handle = setup();
    const destinations = { uk: makeEligible("uk", 40) };
    step(handle, connectedTo("uk", destinations));

    input(handle, { type: "listOpened" });
    step(handle, connectedTo("uk", destinations));

    expect(handle.model.listOpen).toBe(true);
  });

  it("keeps the list open when the backend switches destination under us", () => {
    const handle = setup();
    step(handle, connectedTo("uk", UK_USA));

    input(handle, { type: "listOpened" });
    step(handle, connectedTo("usa", UK_USA));

    expect(handle.model.listOpen, "only entering live closes the list").toBe(
      true,
    );
    expect(handle.model.active).toBe("usa");
  });

  it("retargets active when the backend switches destination under us", () => {
    const handle = setup();
    step(handle, connectedTo("uk", UK_USA));
    step(handle, connectedTo("usa", UK_USA));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode, "already live, so auto is kept")
      .toEqual({ mode: "live", auto: true });
  });
});

describe("statusUpdate — leaving live", () => {
  it("hands back to auto when auto was on for the tunnel", () => {
    const handle = setup();
    step(handle, connectedTo("uk", UK_USA));

    step(handle, statusFor(UK_USA));

    expect(handle.model.active, "it starts from where we were").toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });

    armSearch(handle, UK_USA, "uk", "usa");
    expect(handle.model.mode, "and auto may move on from there")
      .toMatchObject({ pending: { candidateId: "usa" } });
  });

  it("parks on the user's own pick, and the selection holds", async () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");
    input(handle, { type: "connectIssued", id: "uk" });
    step(handle, connectedTo("uk", UK_USA));

    step(handle, statusFor(UK_USA));
    expect(handle.model.mode).toEqual({ mode: "selected" });

    await vi.advanceTimersByTimeAsync(60_000);
    step(handle, statusFor(UK_USA));
    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("does not close the list", () => {
    const handle = setup();
    const destinations = { uk: makeEligible("uk", 40) };
    step(handle, connectedTo("uk", destinations));
    input(handle, { type: "listOpened" });

    step(handle, statusFor(destinations));

    expect(handle.model.listOpen).toBe(true);
  });
});

describe("statusUpdate — suspension", () => {
  it("freezes the mode while the list is open", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    input(handle, { type: "listOpened" });

    step(handle, statusFor(UK_USA));

    expect(handle.model.mode, "nor arm a candidate")
      .toEqual({ mode: "auto", pending: null });
    expect(handle.model.active, "a suspended model does not switch").toBe("uk");
  });

  it("ends the suspension and cold starts when the active is pruned away", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    input(handle, { type: "listOpened" });

    step(handle, statusFor({ fr: makeEligible("fr", 75) }));

    expect(handle.model.listOpen, "a list over a vanished destination closes")
      .toBe(false);
    expect(handle.model.active).toBe("fr");
  });
});

describe("statusUpdate — selected", () => {
  it("holds the selection even once the destination stops being ready", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    step(
      handle,
      statusFor({
        uk: makeUnavailable("uk"),
        usa: makeEligible("usa", 100),
      }),
    );

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toMatchObject({ mode: "selected" });
  });

  it("never expires, however long a better destination waits", async () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    for (let poll = 0; poll < 10; poll++) {
      await vi.advanceTimersByTimeAsync(10_000);
      step(handle, statusFor(UK_USA));
    }

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
    expect(effectiveActive(handle.model, Date.now())).toBe("uk");
  });

  it("ends only when its destination disappears", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    step(handle, statusFor({ usa: makeEligible("usa", 100) }));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });
});

describe("auto — arming", () => {
  it("arms a countdown toward a better destination", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    armSearch(handle, UK_USA, "uk", "usa");

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({
      mode: "auto",
      pending: {
        candidateId: "usa",
        countdownEndsAt: Date.now() + SWITCH_COUNTDOWN_MS,
      },
    });
  });

  // The sort already sinks ungraded routes, so isolating the eligibility rule needs every destination ungraded.
  it("never arms toward a destination the daemon has not graded", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    step(
      handle,
      statusFor({ uk: makeUngraded("uk"), usa: makeUngraded("usa") }),
    );

    expect(
      handle.model.active,
      "we stay put rather than chase an ungraded route",
    )
      .toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("commits when the countdown ends, staying in auto", async () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    await vi.advanceTimersByTimeAsync(SWITCH_COUNTDOWN_MS);

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expectInvariants(handle.model);
  });

  it("commits from the clock when the timer was never allowed to fire", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });

    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS);
    step(handle, statusFor(UK_USA));

    expect(handle.model.active).toBe("usa");
  });

  it("discards a pending slept past by more than one poll instead of committing it", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS + STATUS_POLL_MS + 1);
    step(handle, statusFor(UK_USA));

    // dropped rather than committed blind; the next search round decides afresh
    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("discards a pending its own timer slept through", async () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    // the clock jumps with the pending timer, so it fires this late
    vi.setSystemTime(Date.now() + STATUS_POLL_MS + 1);
    await vi.advanceTimersByTimeAsync(SWITCH_COUNTDOWN_MS);

    expect(handle.model.active, "the clock decides, not the timer").toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expectInvariants(handle.model);
  });
});

describe("auto — committing", () => {
  it("commits the due candidate, then waits a full interval before searching again", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS);
    const withFr = {
      uk: makeEligible("uk", 40),
      usa: makeEligible("usa", 75),
      fr: makeEligible("fr", 100),
    };
    step(handle, searchStatus(withFr, "usa", "fr"));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.search).toBe(null);
  });
});

describe("auto — disarming", () => {
  it("drops the pending when its candidate stops being connectable", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    const usaRefused: DestinationState = {
      ...UK_USA.usa,
      route_health: {
        ...UK_USA.usa.route_health!,
        state: { type: "not_allowed" },
      },
    };
    step(handle, statusFor({ uk: UK_USA.uk, usa: usaRefused }));

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("disarms when health data disappears entirely", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    step(
      handle,
      statusFor({ uk: makeUnavailable("uk"), usa: makeUnavailable("usa") }),
    );

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.active).toBe("uk");
  });
});

describe("auto — search", () => {
  it("waits a full interval on the card's exit before searching", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS - 1);
    step(handle, searchStatus(UK_USA, "uk", "usa"));

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.search).toBe(null);
  });

  it("asks for a quick probe when the candidate has no fresh result, then decides on it", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);
    const cardProbe = [probeViewFor("uk", OPEN_SLOTS, 200)];
    step(handle, { ...statusFor(UK_USA), probes: cardProbe });

    expect(handle.model.search).toEqual({
      candidateId: "usa",
      startedAt: Date.now(),
    });
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });

    vi.setSystemTime(Date.now() + 3_000);
    step(handle, searchStatus(UK_USA, "uk", "usa"));

    expect(handle.model.search).toBe(null);
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
  });

  it("skips exits scoring below ours, so no quick probe is asked for", () => {
    const handle = setup();
    const better = {
      uk: makeEligible("uk", 100),
      usa: makeEligible("usa", 40),
    };
    step(handle, statusFor(better));
    expect(handle.model.active).toBe("uk");

    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);
    step(handle, searchStatus(better, "uk", "usa"));

    expect(handle.model.search).toBe(null);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("takes an exit scoring the same as ours", () => {
    const handle = setup();
    const even = { uk: makeEligible("uk", 75), usa: makeEligible("usa", 75) };
    step(handle, statusFor(even));
    const active = handle.model.active!;
    const other = active === "uk" ? "usa" : "uk";

    armSearch(handle, even, active, other);

    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: other },
    });
  });

  it("stays when the candidate's quick probe is not faster than our probe's ping", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);

    step(handle, searchStatus(UK_USA, "uk", "usa", 200, 200));

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.search).toBe(null);
  });

  it("skips the round while the card's probe has no ping yet", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);

    step(handle, { ...searchStatus(UK_USA, "uk", "usa"), probes: [] });

    expect(handle.model.search).toBe(null);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("picks among equally eligible exits by the random source", () => {
    const pickLast = createDestinationMode(
      { preferredLocation: null },
      () => 0.99,
    );
    const three = {
      uk: makeEligible("uk", 40),
      fr: makeEligible("fr", 100),
      usa: makeEligible("usa", 100),
    };
    step(pickLast, statusFor({ uk: makeEligible("uk", 40) }));
    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);
    step(pickLast, {
      ...statusFor(three),
      probes: [probeViewFor("uk", OPEN_SLOTS, 200)],
    });

    expect(pickLast.model.search?.candidateId).toBe("usa");
  });

  it("gives up on a quick probe that never answers", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);
    const cardProbe = [probeViewFor("uk", OPEN_SLOTS, 200)];
    step(handle, { ...statusFor(UK_USA), probes: cardProbe });
    expect(handle.model.search).not.toBe(null);

    vi.setSystemTime(Date.now() + QUICK_PROBE_TIMEOUT_MS);
    step(handle, { ...statusFor(UK_USA), probes: cardProbe });

    expect(handle.model.search).toBe(null);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("ends a running round when the list opens", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    vi.setSystemTime(Date.now() + AUTO_SEARCH_INTERVAL_MS);
    step(handle, {
      ...statusFor(UK_USA),
      probes: [probeViewFor("uk", OPEN_SLOTS, 200)],
    });

    input(handle, { type: "listOpened" });

    expect(handle.model.search).toBe(null);
  });
});

describe("cold start", () => {
  it("starts on the most recent exit regardless of readiness, then stops resuming", () => {
    const handle = setup();

    step(
      handle,
      statusFor({
        uk: makeUnavailable("uk"),
        usa: makeEligible("usa", 100),
      }, ["uk", "usa"]),
    );

    expect(handle.model.active).toBe("uk");
    // where the last session left off is the user's choice, not auto's proposal
    expect(handle.model.mode).toEqual({ mode: "selected" });
    expect(handle.model.resumeLastSession).toBe(false);
  });

  it("holds the most recent exit like any selection, past any number of polls", async () => {
    const handle = setup();
    step(handle, statusFor(UK_USA, ["uk"]));

    await vi.advanceTimersByTimeAsync(60_000);
    step(handle, statusFor(UK_USA, ["uk"]));

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("stays in auto when the promotion is merely the best destination", () => {
    const handle = setup();

    step(handle, statusFor({ usa: makeEligible("usa", 100) }));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("stays in auto when the promotion is a ready preferred location", () => {
    const handle = setup({ preferredLocation: "fr" });

    step(handle, statusFor({ fr: makeEligible("fr", 75) }));

    expect(handle.model.active).toBe("fr");
    // preferred is an input to the candidate, not a selection of its own
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("outranks a ready preferred location", () => {
    const handle = setup({ preferredLocation: "fr" });

    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        fr: makeEligible("fr", 75),
      }, ["uk"]),
    );

    expect(handle.model.active).toBe("uk");
    expect(
      handle.model.preferredLocation,
      "unspent: auto's input once auto is on again",
    )
      .toBe("fr");
  });

  it("falls through to the best candidate when the most recent exit is not offered", () => {
    const handle = setup();

    step(handle, statusFor({ usa: makeEligible("usa", 100) }, ["gone"]));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.resumeLastSession).toBe(false);
  });

  it("is consulted once per launch, not again mid-session", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA, ["uk"]));
    expect(handle.model.active).toBe("uk");

    // uk vanishes, forcing a mid-session cold start
    step(handle, statusFor({ usa: makeEligible("usa", 100) }, ["uk"]));
    expect(handle.model.active).toBe("usa");

    // and coming back does not reinstate it
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 100),
        usa: makeEligible("usa", 100),
      }, ["uk"]),
    );
    expect(handle.model.active).toBe("usa");
  });

  it("promotes an unspent ready preferred location immediately, spending the shot", () => {
    const handle = setup({ preferredLocation: "fr" });

    step(
      handle,
      statusFor({
        fr: makeEligible("fr", 10),
        usa: makeEligible("usa", 100),
      }),
    );

    expect(handle.model.active).toBe("fr");
    expect(handle.model.preferredLocation).toBeNull();
    expect(handle.model.mode, "a promotion never arms a countdown")
      .toEqual({ mode: "auto", pending: null });
  });

  it("discards an armed pending and promotes directly when the active is pruned", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });

    // uk vanishes mid-countdown; a countdown with nothing to switch away from cannot survive
    step(handle, statusFor({ usa: makeEligible("usa", 100) }));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode, "promotion, not a countdown")
      .toEqual({ mode: "auto", pending: null });
  });

  it("promotes the sort head when there is nothing else to go on", () => {
    const handle = setup();

    step(handle, statusFor(UK_USA));

    expect(handle.model.active).toBe("usa");
  });
});

describe("preferred location", () => {
  it("becomes the candidate under the ordinary countdown once routable", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 100),
        fr: makeUnavailable("fr"),
      }),
    );
    expect(handle.model.active).toBe("uk");

    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 100),
        fr: makeEligible("fr", 10),
      }),
    );

    expect(handle.model.mode).toMatchObject({ pending: { candidateId: "fr" } });
  });

  it("arms even at a grade equal to the active's", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 75),
        fr: makeUnavailable("fr"),
      }),
    );

    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 75),
        fr: makeEligible("fr", 75),
      }),
    );

    expect(handle.model.mode).toMatchObject({ pending: { candidateId: "fr" } });
  });

  it("does not take over a countdown already running", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    const withoutFr = {
      uk: makeEligible("uk", 40),
      usa: makeEligible("usa", 100),
      fr: makeUnavailable("fr"),
    };
    armSearch(handle, withoutFr, "uk", "usa");
    const armed = handle.model.mode;

    vi.setSystemTime(Date.now() + 1_000);
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        usa: makeEligible("usa", 100),
        fr: makeEligible("fr", 10),
      }),
    );

    expect(handle.model.mode).toEqual(armed);
  });

  it("is spent only once it becomes active", async () => {
    const handle = setup({ preferredLocation: "fr" });
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        fr: makeEligible("fr", 10),
      }),
    );
    expect(handle.model.preferredLocation).toBe("fr");

    await vi.advanceTimersByTimeAsync(SWITCH_COUNTDOWN_MS);

    expect(handle.model.active).toBe("fr");
    expect(handle.model.preferredLocation).toBeNull();
  });

  it("keeps its shot when it stops being ready before committing", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        fr: makeEligible("fr", 10),
      }),
    );

    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        fr: makeUnavailable("fr"),
      }),
    );

    expect(handle.model.preferredLocation).toBe("fr");
  });

  it("is not spent by the user choosing something else", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(
      handle,
      statusFor({
        uk: makeEligible("uk", 40),
        usa: makeEligible("usa", 100),
        fr: makeUnavailable("fr"),
      }),
    );

    pick(handle, "uk");

    expect(
      handle.model.active,
      "the pick has to land for this to mean anything",
    )
      .toBe("uk");
    expect(handle.model.preferredLocation).toBe("fr");
  });

  it("needs a graded path, not just a routable state", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    step(
      handle,
      statusFor({ uk: makeEligible("uk", 40), fr: makeUngraded("fr") }),
    );

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.preferredLocation).toBe("fr");
  });
});

describe("listOpened", () => {
  it("clears an armed pending", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    input(handle, { type: "listOpened" });

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.active).toBe("uk");
    expect(handle.model.listOpen).toBe(true);
  });

  it("leaves a selection as it is", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    input(handle, { type: "listOpened" });

    expect(handle.model.mode).toEqual({ mode: "selected" });
  });
});

describe("confirmOpened and confirmClosed — the exit cost view", () => {
  it("drops an armed pending and holds auto while the cost shows", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    input(handle, { type: "confirmOpened" });

    expect(handle.model.confirming).toBe(true);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    for (let poll = 0; poll < 5; poll++) {
      vi.advanceTimersByTime(SWITCH_COUNTDOWN_MS);
      step(handle, statusFor(UK_USA));
    }
    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("commits a due pending first, the exit Connect already resolved", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS);

    input(handle, { type: "confirmOpened" });

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("lets auto choose again once it closes", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    input(handle, { type: "confirmOpened" });
    step(handle, statusFor(UK_USA));

    input(handle, { type: "confirmClosed" });
    armSearch(handle, UK_USA, "uk", "usa");

    expect(handle.model.confirming).toBe(false);
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
  });

  it("ends with the connect it was waiting for", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    input(handle, { type: "confirmOpened" });

    input(handle, { type: "connectIssued", id: "usa" });

    expect(handle.model.confirming).toBe(false);
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
  });

  it("ends when its destination disappears", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    input(handle, { type: "confirmOpened" });

    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    expect(handle.model.confirming).toBe(false);
    expect(handle.model.active).toBe("uk");
  });
});

describe("listClosed — cancelled", () => {
  it("resumes auto from a clean slate", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    input(handle, { type: "listOpened" });

    input(handle, { type: "listClosed", picked: null });

    expect(handle.model.listOpen).toBe(false);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });

    armSearch(handle, UK_USA, "uk", "usa");
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
  });

  it("leaves a selection as it is", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");
    input(handle, { type: "listOpened" });

    vi.setSystemTime(Date.now() + 60_000);
    input(handle, { type: "listClosed", picked: null });

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("leaves live alone", () => {
    const handle = setup();
    const destinations = { uk: makeEligible("uk", 40) };
    step(handle, connectedTo("uk", destinations));
    input(handle, { type: "listOpened" });

    input(handle, { type: "listClosed", picked: null });

    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
  });
});

describe("autoResumed", () => {
  it("drops a manual pick, closes the list and lands on auto's pick at once", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");
    input(handle, { type: "listOpened" });

    input(handle, { type: "autoResumed", status: statusFor(UK_USA) });

    expect(handle.model.listOpen).toBe(false);
    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(cardPhase(handle.model)).toBe("auto");

    step(handle, statusFor(UK_USA));
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("keeps the active destination when nothing is ready", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeUngraded("uk") }));
    pick(handle, "uk");

    input(handle, {
      type: "autoResumed",
      status: statusFor({ uk: makeUngraded("uk"), usa: makeUngraded("usa") }),
    });

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("without a status, only hands back to auto", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    input(handle, { type: "autoResumed", status: null });

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("never switches a live tunnel, but resumes auto once it ends", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");
    input(handle, { type: "connectIssued", id: "uk" });
    step(handle, connectedTo("uk", UK_USA));
    input(handle, { type: "listOpened" });

    input(handle, { type: "autoResumed", status: connectedTo("uk", UK_USA) });

    expect(handle.model.listOpen).toBe(false);
    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });

    step(handle, statusFor(UK_USA));
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });
});

describe("autoCandidate", () => {
  it("takes the preferred location while it is ready, else the sort head", () => {
    expect(autoCandidate(statusFor(UK_USA), null)).toBe("usa");
    expect(autoCandidate(statusFor(UK_USA), "uk")).toBe("uk");
    expect(autoCandidate(statusFor(UK_USA), "gone")).toBe("usa");
  });
});

describe("listClosed — picked", () => {
  it("makes the pick active and selected", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    expect(handle.model.active).toBe("usa");

    pick(handle, "uk");

    expect(handle.model.active).toBe("uk");
    expect(handle.model.listOpen).toBe(false);
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("stays live when the pick connected on the way out, now as the user's pick", () => {
    const handle = setup();
    // cold start lands on the faster usa, so uk is the pick that actually moves
    step(handle, statusFor(UK_USA));

    input(handle, { type: "listOpened" });
    // the list issues connect before it closes
    input(handle, { type: "connectIssued", id: "uk" });
    input(handle, { type: "listClosed", picked: "uk" });

    expect(handle.model.mode).toEqual({ mode: "live", auto: false });
    expect(handle.model.active).toBe("uk");

    // the tunnel ends on the exit the user switched to, and stays there
    step(handle, connectedTo("uk", UK_USA));
    step(handle, statusFor(UK_USA));
    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("selects the already-active destination, taking it from auto", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    pick(handle, "uk");

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("activates a pick made before anything is active", () => {
    const handle = setup();

    pick(handle, "uk");

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toMatchObject({ mode: "selected" });
  });
});

describe("a due pending is committed, not discarded", () => {
  /** uk active with a pending on usa, the clock already past its deadline but the timer never fired. */
  function duePending(handle: DestinationModeHandle, pastDeadline = 0): void {
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS + pastDeadline);
  }

  it("listOpened lands on the candidate the clock already chose", () => {
    const handle = setup();
    duePending(handle);

    input(handle, { type: "listOpened" });

    expect(handle.model.active, "effectiveActive already reported usa")
      .toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.listOpen).toBe(true);
  });

  it("listOpened discards a stale pending", () => {
    const handle = setup();
    duePending(handle, STATUS_POLL_MS + 1);

    input(handle, { type: "listOpened" });

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });
});

describe("connectIssued — a switch says whose pick it is", () => {
  it("marks a confirmed switch to a listed exit as the user's", () => {
    const handle = setup();
    step(handle, connectedTo("usa", UK_USA));
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });

    input(handle, { type: "connectIssued", id: "uk", auto: false });

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "live", auto: false });
  });

  it("marks a confirmed switch to auto's pick as auto's", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");
    step(handle, connectedTo("uk", UK_USA));

    input(handle, { type: "connectIssued", id: "usa", auto: true });

    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
    step(handle, statusFor(UK_USA));
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });
});

describe("connectIssued", () => {
  it("moves active ahead of the service and enters live", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));

    input(handle, { type: "connectIssued", id: "uk" });

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
  });

  it("records a connect on a selection as the user's tunnel", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");

    input(handle, { type: "connectIssued", id: "uk" });

    expect(handle.model.mode).toEqual({ mode: "live", auto: false });
  });

  it("keeps the tunnel's auto flag across a connect issued while live", () => {
    const handle = setup();
    step(handle, connectedTo("usa", UK_USA));

    input(handle, { type: "connectIssued", id: "uk" });

    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
  });

  it("clears an armed pending, so nothing counts down during the attempt", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });

    input(handle, { type: "connectIssued", id: "uk" });

    expect(handle.model.mode).toEqual({ mode: "live", auto: true });
    expect(
      effectiveActive(handle.model, Date.now() + SWITCH_COUNTDOWN_MS),
      "the candidate never commits",
    ).toBe("uk");
  });

  it("replaces the promotion when the startup connect disagrees with it", () => {
    // cold start takes the most recent exit regardless of readiness; pickStartupTarget needs ready
    const handle = setup();
    step(
      handle,
      statusFor({ uk: makeUngraded("uk"), usa: makeEligible("usa", 100) }, [
        "uk",
      ]),
    );
    expect(handle.model.active).toBe("uk");

    input(handle, { type: "connectIssued", id: "usa" });

    expect(handle.model.active).toBe("usa");
    expect(
      handle.model.mode,
      "it left a selection, so the tunnel is the user's",
    )
      .toEqual({ mode: "live", auto: false });
  });

  it("leaves a failed attempt on a selection parked there", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "uk");
    input(handle, { type: "connectIssued", id: "uk" });

    // the connect failed: the next status carries no connection at all
    step(handle, statusFor(UK_USA));

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "selected" });
  });

  it("hands a failed attempt made under auto back to auto", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    input(handle, { type: "connectIssued", id: "usa" });

    step(handle, statusFor(UK_USA));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });
});

describe("cardPhase — which label the card wears", () => {
  it("wears auto's label only while nothing is pending", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    expect(cardPhase(handle.model)).toBe("auto");
  });

  it("drops auto's label once a candidate is armed", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "uk", "usa");

    expect(cardPhase(handle.model), "no longer provably best")
      .toBe("selected");
  });

  it("reads as connecting while live", () => {
    const handle = setup();
    step(handle, connectedTo("uk", { uk: makeEligible("uk", 40) }));

    expect(cardPhase(handle.model)).toBe("connecting");
  });

  it("calls a user selection selected, even when it is the best destination", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA));
    pick(handle, "usa");

    expect(cardPhase(handle.model)).toBe("selected");
  });
});

describe("reset", () => {
  it("clears suspension along with everything else", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    input(handle, { type: "listOpened" });
    expect(handle.model.listOpen, "otherwise the reset proves nothing").toBe(
      true,
    );

    handle.reset({ preferredLocation: null });

    expect(handle.model.listOpen).toBe(false);
    expect(handle.model.active).toBeNull();
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expectInvariants(handle.model);
  });
});

describe("invariants hold under randomized traffic", () => {
  // Seeded so a failure reproduces; the point is orderings no hand-written case thinks to try.
  const mulberry32 = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const IDS = ["a", "b", "c", "d"];
  const PERCENTS_OF_BEST = [100, 75, 40, 10];

  /** A selection outlives everything but its destination disappearing. */
  function expectSelectionKept(
    before: DestinationMode,
    after: DestinationMode,
    what: string,
    offered: string[] | null = null,
  ): void {
    if (before.mode.mode !== "selected" || after.mode.mode === "live") return;
    if (offered !== null && !offered.includes(before.active!)) return;
    expect(after.active, `${what} moved a selection off its exit`)
      .toBe(before.active);
    expect(after.mode, `${what} ended a selection`).toEqual({
      mode: "selected",
    });
  }

  it.each(Array.from({ length: 25 }, (_, i) => i + 1))(
    "survives sequence seed %i",
    (seed) => {
      const random = mulberry32(seed);
      const handle = setup({ preferredLocation: "c" });

      for (let stepIndex = 0; stepIndex < 60; stepIndex++) {
        const offered = IDS.filter(() => random() > 0.25);
        const destinations: Record<string, DestinationState> = {};
        for (const id of offered) {
          const roll = random();
          destinations[id] = roll < 0.15
            ? makeUnavailable(id)
            : roll < 0.3
            ? makeUngraded(id)
            : makeEligible(
              id,
              PERCENTS_OF_BEST[Math.floor(random() * PERCENTS_OF_BEST.length)],
            );
        }

        const liveRoll = random();
        const liveId = offered.length > 0
          ? offered[Math.floor(random() * offered.length)]
          : null;
        const status = liveRoll < 0.2 && liveId !== null
          ? connectedTo(liveId, destinations)
          : liveRoll < 0.3 && liveId !== null
          ? connectingTo(liveId, destinations)
          : statusFor(destinations);

        const beforeStatus = { ...handle.model };
        step(handle, status);
        expectSelectionKept(
          beforeStatus,
          handle.model,
          "a status update",
          offered,
        );
        if (
          handle.model.mode.mode === "selected" &&
          beforeStatus.mode.mode !== "selected"
        ) {
          // the one way a status update selects: ending the user's own tunnel
          expect(beforeStatus.mode).toEqual({ mode: "live", auto: false });
        }

        const action = random();
        const beforeInput = { ...handle.model };
        let picked: string | null = null;
        if (action < 0.1) {
          input(handle, { type: "listOpened" });
        } else if (action < 0.2) {
          picked = random() < 0.5
            ? null
            : IDS[Math.floor(random() * IDS.length)];
          input(handle, { type: "listClosed", picked });
        } else if (action < 0.25) {
          input(handle, { type: "autoResumed", status });
        } else if (action < 0.3) {
          input(handle, {
            type: "connectIssued",
            id: IDS[Math.floor(random() * IDS.length)],
          });
        } else if (action < 0.35) {
          input(handle, { type: "confirmOpened" });
        } else if (action < 0.4) {
          input(handle, { type: "confirmClosed" });
        }

        if (
          handle.model.mode.mode === "selected" &&
          beforeInput.mode.mode !== "selected"
        ) {
          expect(picked, "only a pick from the list selects").not.toBeNull();
        }
        if (picked === null && action >= 0.1 && action < 0.2) {
          expectSelectionKept(beforeInput, handle.model, "a cancelled list");
        }

        const beforeTimers = { ...handle.model };
        vi.advanceTimersByTime(Math.floor(random() * 4_000));
        expectInvariants(handle.model);
        expectSelectionKept(beforeTimers, handle.model, "the clock");
      }
    },
  );
});
