import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  connectionDestination,
  type Destination,
  type DestinationState,
  type RouteHealthState,
} from "@src/services/vpnService.ts";
import {
  autoCandidate,
  BLOCKED_RECHECK_MS,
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
import { bestExit, rankContext } from "@src/utils/destinations.ts";
import {
  checkedQuickProbe,
  makeDestination,
  probeViewFor,
  scoredRouteHealth,
  unscoredRouteHealth,
} from "@src/testing/destinations.ts";

// Derived from docs/destinationMode.md — where spec and implementation disagree, the spec wins and the case is expected to fail.

const BASE_DESTINATION: Destination = makeDestination({
  id: "a",
  address: "0x1234",
  geo: { country: "de", source: { type: "announced_ip" } },
});

/** Scored by the daemon, not checked yet. */
function makeEligible(id: string, score = 80): DestinationState {
  return {
    destination: { ...BASE_DESTINATION, id },
    route_health: scoredRouteHealth(score),
  };
}

/** Scored, and the score includes a check of the exit. */
function makeChecked(id: string, score = 80): DestinationState {
  return {
    destination: { ...BASE_DESTINATION, id },
    route_health: scoredRouteHealth(score, true),
  };
}

/** Its last check failed, so the daemon gives it no score. */
function makeUnscored(id: string): DestinationState {
  return {
    destination: { ...BASE_DESTINATION, id },
    route_health: unscoredRouteHealth({ type: "check_failed", error: "x" }),
  };
}

function makeUnavailable(id: string): DestinationState {
  return { destination: { ...BASE_DESTINATION, id }, route_health: null };
}

const scoreOf = (d: DestinationState) => d.route_health?.quality?.score ?? -1;

/** Offered best first, as the daemon lists them. */
/** A failed or full check from `checkedAt`, which the daemon keeps until the next one. */
function makeBlocked(
  id: string,
  phase: "check_failed" | "full" | "incompatible",
  checkedAt: number,
): DestinationState {
  const slots = { total: 8, available: 0, connected: 8 };
  const states: Record<typeof phase, RouteHealthState> = {
    check_failed: { type: "check_failed", error: "x" },
    full: { type: "full" },
    incompatible: { type: "incompatible", offered: ["v0"] },
  };
  const quickProbe = phase === "check_failed"
    ? { type: "failed" as const, checked_at: checkedAt, error: "x" }
    : checkedQuickProbe(slots, 100, checkedAt);
  return {
    destination: { ...BASE_DESTINATION, id },
    route_health: {
      ...unscoredRouteHealth(states[phase]),
      quick_probe: quickProbe,
    },
  };
}

function statusFor(
  destinations: Record<string, DestinationState>,
  recent: string[] = [],
): ModeAppState {
  const ranked = Object.values(destinations).sort((a, b) =>
    scoreOf(b) - scoreOf(a)
  );
  return statusInOrder(ranked, recent);
}

/** Offered in exactly this order, whatever the scores say. */
function statusInOrder(
  ranked: DestinationState[],
  recent: string[] = [],
): ModeAppState {
  const destinations = Object.fromEntries(
    ranked.map((d) => [d.destination.id, d]),
  );
  return {
    availableDestinations: ranked.map((d) => d.destination),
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

/** Shows `candidate` checked, so auto arms toward it. */
function armSearch(
  handle: DestinationModeHandle,
  destinations: Record<string, DestinationState>,
  candidate: string,
): void {
  const checked = makeChecked(
    candidate,
    destinations[candidate].route_health?.quality?.score,
  );
  step(handle, statusFor({ ...destinations, [candidate]: checked }));
}

const UK_USA = {
  uk: makeEligible("uk", 40),
  usa: makeEligible("usa", 90),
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
    armSearch(handle, UK_USA, "usa");

    expect(handle.model.active).toBe("uk");
    expect(effectiveActive(handle.model, Date.now())).toBe("uk");
    expect(effectiveActive(handle.model, Date.now() + SWITCH_COUNTDOWN_MS - 1))
      .toBe("uk");
  });

  it("reports the candidate from the deadline, before the commit timer has run", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

    const deadline = Date.now() + SWITCH_COUNTDOWN_MS;
    expect(effectiveActive(handle.model, deadline)).toBe("usa");
    expect(handle.model.active, "the store has not committed yet").toBe("uk");
  });

  it("falls back to active for a pending gone stale by more than one poll", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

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
    armSearch(handle, UK_USA, "usa");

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
    armSearch(handle, UK_USA, "usa");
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

    armSearch(handle, UK_USA, "usa");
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

    armSearch(handle, UK_USA, "usa");

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({
      mode: "auto",
      pending: {
        candidateId: "usa",
        countdownEndsAt: Date.now() + SWITCH_COUNTDOWN_MS,
      },
    });
  });

  it("never arms toward an exit without a score", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    step(
      handle,
      statusFor({ uk: makeUnscored("uk"), usa: makeUnscored("usa") }),
    );

    expect(handle.model.active, "we stay put rather than chase a failed exit")
      .toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("commits when the countdown ends, staying in auto", async () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

    await vi.advanceTimersByTimeAsync(SWITCH_COUNTDOWN_MS);

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expectInvariants(handle.model);
  });

  it("commits from the clock when the timer was never allowed to fire", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");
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
    armSearch(handle, UK_USA, "usa");

    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS + STATUS_POLL_MS + 1);
    step(handle, statusFor(UK_USA));

    // dropped rather than committed blind; the next search round decides afresh
    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("discards a pending its own timer slept through", async () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

    // the clock jumps with the pending timer, so it fires this late
    vi.setSystemTime(Date.now() + STATUS_POLL_MS + 1);
    await vi.advanceTimersByTimeAsync(SWITCH_COUNTDOWN_MS);

    expect(handle.model.active, "the clock decides, not the timer").toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expectInvariants(handle.model);
  });
});

describe("auto — committing", () => {
  it("commits the due candidate, then arms at once toward an even better checked exit", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

    vi.setSystemTime(Date.now() + SWITCH_COUNTDOWN_MS);
    const withFr = {
      uk: makeEligible("uk", 40),
      usa: makeChecked("usa", 75),
      fr: makeChecked("fr", 100),
    };
    step(handle, statusFor(withFr));

    expect(handle.model.active).toBe("usa");
    expect(handle.model.mode).toEqual({
      mode: "auto",
      pending: {
        candidateId: "fr",
        countdownEndsAt: Date.now() + SWITCH_COUNTDOWN_MS,
      },
    });
  });
});

describe("auto — disarming", () => {
  it("drops the pending when its candidate stops being connectable", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

    step(handle, statusFor({ uk: UK_USA.uk, usa: makeUnscored("usa") }));

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("disarms when health data disappears entirely", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

    step(
      handle,
      statusFor({ uk: makeUnavailable("uk"), usa: makeUnavailable("usa") }),
    );

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.active).toBe("uk");
  });
});

describe("auto — search", () => {
  function settledOnUk(): DestinationModeHandle {
    const handle = setup();
    step(handle, statusFor({ uk: makeChecked("uk", 40) }));
    return handle;
  }

  it("arms on the very next status after landing, with no dwell", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeChecked("uk", 40) }));

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeChecked("usa", 90) }),
    );

    expect(handle.model.mode).toEqual({
      mode: "auto",
      pending: {
        candidateId: "usa",
        countdownEndsAt: Date.now() + SWITCH_COUNTDOWN_MS,
      },
    });
  });

  it("arms toward a checked exit the daemon scores higher", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeChecked("usa", 90) }),
    );

    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
    expect(handle.model.quickProbe).toBe(null);
  });

  it("asks for a quick probe of an unchecked better exit, then arms once its score includes the check", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeEligible("usa", 90) }),
    );
    expect(handle.model.quickProbe).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeChecked("usa", 70) }),
    );
    expect(handle.model.quickProbe).toBe(null);
    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
  });

  it("keeps asking for the same exit while its quick probe runs", () => {
    const handle = settledOnUk();
    const probing: DestinationState = {
      ...makeEligible("usa", 90),
      route_health: { ...scoredRouteHealth(90), quick_probing_since: 1 },
    };

    step(handle, statusFor({ uk: makeChecked("uk", 40), usa: probing }));

    expect(handle.model.quickProbe).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("takes the daemon's first better exit, not the highest score further down", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusInOrder([
        makeChecked("fr", 60),
        makeChecked("uk", 40),
        makeChecked("usa", 95),
      ]),
    );

    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "fr" },
    });
  });

  it("skips exits ahead of it that cannot be picked", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusInOrder([
        makeUnscored("fr"),
        makeUnavailable("de"),
        makeChecked("usa", 70),
        makeChecked("uk", 40),
      ]),
    );

    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
  });

  it("stays when no exit has more bars, a higher score within ours included", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeChecked("usa", 59),
        fr: makeChecked("fr", 55),
      }),
    );

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.quickProbe, "no probe for checked exits")
      .toBe(null);
  });

  it("quick-probes an unchecked exit with a higher score, even within our bars", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeEligible("usa", 45) }),
    );

    expect(handle.model.quickProbe).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("arms toward a checked exit a bar above, past an unchecked one scoring higher", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusInOrder([
        makeEligible("usa", 95),
        makeChecked("fr", 65),
        makeChecked("uk", 40),
      ]),
    );

    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "fr" },
    });
    expect(handle.model.quickProbe).toBe(null);
  });

  it("asks nothing of a checked exit that scores higher but sits within our bars", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeChecked("usa", 55) }),
    );

    expect(handle.model.quickProbe).toBe(null);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("quick-probes the first unchecked higher score, past a checked one within our bars", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusInOrder([
        makeChecked("usa", 55),
        makeEligible("fr", 50),
        makeChecked("uk", 40),
      ]),
    );

    expect(handle.model.quickProbe).toBe("fr");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("drops a candidate whose checked score falls back to our bars", () => {
    const handle = settledOnUk();
    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeEligible("usa", 70) }),
    );
    expect(handle.model.quickProbe).toBe("usa");

    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeChecked("usa", 50) }),
    );

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.quickProbe).toBe(null);
  });

  it("counts an unscored card exit as zero, so any scored exit beats it", () => {
    const handle = settledOnUk();

    step(
      handle,
      statusFor({ uk: makeUnscored("uk"), usa: makeChecked("usa", 5) }),
    );

    expect(handle.model.mode).toMatchObject({
      pending: { candidateId: "usa" },
    });
  });

  it("drops a candidate whose check failed and asks for the next one", () => {
    const handle = settledOnUk();
    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeEligible("usa", 90),
        fr: makeEligible("fr", 60),
      }),
    );
    expect(handle.model.quickProbe).toBe("usa");

    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeUnscored("usa"),
        fr: makeEligible("fr", 60),
      }),
    );

    expect(handle.model.quickProbe).toBe("fr");
  });

  it("forgets its quick-probe request when the list opens", () => {
    const handle = settledOnUk();
    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeEligible("usa", 90) }),
    );

    input(handle, { type: "listOpened" });

    expect(handle.model.quickProbe).toBe(null);
  });

  it("forgets its quick-probe request when a connect is issued", () => {
    const handle = settledOnUk();
    step(
      handle,
      statusFor({ uk: makeChecked("uk", 40), usa: makeEligible("usa", 90) }),
    );

    input(handle, { type: "connectIssued", id: "uk" });

    expect(handle.model.quickProbe).toBe(null);
  });

  it("re-checks a failed exit once its check is BLOCKED_RECHECK_MS old", () => {
    const handle = settledOnUk();
    const young = Date.now() - BLOCKED_RECHECK_MS + 1;
    const old = Date.now() - BLOCKED_RECHECK_MS;

    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeBlocked("usa", "check_failed", young),
      }),
    );
    expect(handle.model.quickProbe).toBe(null);

    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeBlocked("usa", "check_failed", old),
      }),
    );
    expect(handle.model.quickProbe).toBe("usa");
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
  });

  it("re-checks a full exit too, but never an incompatible one", () => {
    const handle = settledOnUk();
    const old = Date.now() - BLOCKED_RECHECK_MS;

    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeBlocked("usa", "full", old),
      }),
    );
    expect(handle.model.quickProbe).toBe("usa");

    step(
      handle,
      statusFor({
        uk: makeChecked("uk", 40),
        usa: makeBlocked("usa", "incompatible", old),
      }),
    );
    expect(handle.model.quickProbe).toBe(null);
  });

  it("prefers a better unchecked exit over a re-check", () => {
    const handle = settledOnUk();
    const old = Date.now() - BLOCKED_RECHECK_MS;

    step(
      handle,
      statusInOrder([
        makeBlocked("fr", "check_failed", old),
        makeEligible("usa", 90),
        makeChecked("uk", 40),
      ]),
    );

    expect(handle.model.quickProbe).toBe("usa");
  });

  it("leaves a failed exit with a probe on it to that probe", () => {
    const handle = settledOnUk();
    const old = Date.now() - BLOCKED_RECHECK_MS;
    const status = statusFor({
      uk: makeChecked("uk", 40),
      usa: makeBlocked("usa", "check_failed", old),
    });

    step(handle, {
      ...status,
      probes: [probeViewFor("usa", { total: 8, available: 0, connected: 8 })],
    });

    expect(handle.model.quickProbe).toBe(null);
  });

  it("never looks while live", () => {
    const handle = settledOnUk();

    step(
      handle,
      connectedTo("uk", {
        uk: makeChecked("uk", 40),
        usa: makeEligible("usa", 90),
      }),
    );

    expect(handle.model.quickProbe).toBe(null);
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
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.resumeLastSession).toBe(false);
  });

  it("starts in auto on the most recent exit, so a better checked exit takes over", () => {
    const handle = setup();
    step(handle, statusFor(UK_USA, ["uk"]));

    step(handle, statusFor({ ...UK_USA, usa: makeChecked("usa", 90) }, ["uk"]));

    expect(handle.model.active).toBe("uk");
    expect(handle.model.mode).toMatchObject({
      mode: "auto",
      pending: { candidateId: "usa" },
    });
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
      "unspent: auto arms toward it next",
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
    armSearch(handle, UK_USA, "usa");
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
    armSearch(handle, withoutFr, "usa");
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

  it("needs a score, not just a route", () => {
    const handle = setup({ preferredLocation: "fr" });
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));

    step(
      handle,
      statusFor({ uk: makeEligible("uk", 40), fr: makeUnscored("fr") }),
    );

    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });
    expect(handle.model.preferredLocation).toBe("fr");
  });
});

describe("listOpened", () => {
  it("clears an armed pending", () => {
    const handle = setup();
    step(handle, statusFor({ uk: makeEligible("uk", 40) }));
    armSearch(handle, UK_USA, "usa");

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
    armSearch(handle, UK_USA, "usa");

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
    armSearch(handle, UK_USA, "usa");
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
    armSearch(handle, UK_USA, "usa");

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
    armSearch(handle, UK_USA, "usa");
    input(handle, { type: "listOpened" });

    input(handle, { type: "listClosed", picked: null });

    expect(handle.model.listOpen).toBe(false);
    expect(handle.model.mode).toEqual({ mode: "auto", pending: null });

    armSearch(handle, UK_USA, "usa");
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
    step(handle, statusFor({ uk: makeUnscored("uk") }));
    pick(handle, "uk");

    input(handle, {
      type: "autoResumed",
      status: statusFor({ uk: makeUnscored("uk"), usa: makeUnscored("usa") }),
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

describe("autoResumed — the Auto row's exit", () => {
  it("lands on the best exit over an unspent preferred location, and spends it", () => {
    const handle = setup({ preferredLocation: "uk" });
    step(handle, statusFor({ usa: makeChecked("usa", 90) }));
    input(handle, { type: "listOpened" });

    input(handle, { type: "autoResumed", status: statusFor(UK_USA) });
    expect(handle.model.active, "the row named the best exit").toBe("usa");
    expect(handle.model.preferredLocation).toBe(null);

    step(handle, statusFor(UK_USA));
    expect(handle.model.mode, "nothing pulls it to the preferred exit")
      .toEqual({ mode: "auto", pending: null });
  });
});

describe("bestExit", () => {
  const bestOf = (status: ModeAppState) =>
    bestExit(status, rankContext(status));

  it("is the daemon's first selectable exit, whatever is preferred or active", () => {
    expect(bestOf(statusFor(UK_USA))).toBe("usa");
    expect(
      bestOf(statusInOrder([makeUnscored("fr"), makeChecked("uk", 40)])),
    ).toBe("uk");
    expect(bestOf(statusFor({ fr: makeUnscored("fr") }))).toBe(null);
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
    armSearch(handle, UK_USA, "usa");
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
    armSearch(handle, UK_USA, "usa");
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
      statusFor({ uk: makeUnscored("uk"), usa: makeEligible("usa", 100) }, [
        "uk",
      ]),
    );
    expect(handle.model.active).toBe("uk");

    input(handle, { type: "connectIssued", id: "usa" });

    expect(handle.model.active).toBe("usa");
    expect(
      handle.model.mode,
      "a launch starts in auto, so the tunnel is auto's",
    )
      .toEqual({ mode: "live", auto: true });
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
    armSearch(handle, UK_USA, "usa");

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
  const SCORES = [100, 75, 40, 10];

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
            ? makeUnscored(id)
            : makeEligible(
              id,
              SCORES[Math.floor(random() * SCORES.length)],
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
