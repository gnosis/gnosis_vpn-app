// Spec: docs/destinationMode.md — on disagreement the spec is right and this file has a bug.
import { createStore, type Store as SolidStore } from "solid-js/store";

import {
  type Connection,
  connectionDestination,
  type Destination,
  type DestinationState,
  type ProbeView,
} from "@src/services/vpnService.ts";
import {
  type CardPhase,
  isReady,
  isSelectable,
  probeFor,
  quickProbeVerdict,
  type RankContext,
  rankContext,
  sortByGrade,
} from "@src/utils/destinations.ts";
import { QUICK_PROBE_TIMEOUT_MS } from "./quickProbeScheduler.ts";

// Countdown before auto switches the card to a better destination
export const SWITCH_COUNTDOWN_MS = 5_000;
// How long the card's exit stays before auto looks for a faster one
export const AUTO_SEARCH_INTERVAL_MS = 10_000;
// Auto search takes a candidate's result younger than this as the round's answer
export const QUICK_PROBE_FRESH_MS = 30_000;
// Service poll cadence (src-tauri/src/commands.rs); bounds how late a deadline may be honoured.
export const STATUS_POLL_MS = 2_300;

export interface AutoPending {
  candidateId: string;
  // when the countdown expires and the candidate becomes active
  countdownEndsAt: number;
}

export type AutoMode = {
  mode: "auto";
  pending: AutoPending | null;
};

// The user's own pick: it holds until they pick again or choose Auto.
export type SelectedMode = {
  mode: "selected";
};

export type LiveMode = {
  mode: "live";
  // auto was on for this tunnel, so leaving it hands back to auto
  auto: boolean;
};
export type Mode = AutoMode | SelectedMode | LiveMode;

// One round of auto's search: the exit whose quick probe it waits on.
export interface AutoSearch {
  candidateId: string;
  startedAt: number;
}

export interface DestinationMode {
  active: string | null;
  mode: Mode;
  // Both suspend auto; in the store rather than the view so tests can reach them.
  listOpen: boolean;
  // Connect waits on the exit's cost: the location is chosen, so auto holds off.
  confirming: boolean;
  // From DestinationModeSettings, fixed at creation, then consumed during status updates
  preferredLocation: string | null;
  // The first cold start of a launch resumes the service's most recent exit.
  resumeLastSession: boolean;
  // Auto's running search round; appStore issues its quick probe.
  search: AutoSearch | null;
  // When auto next searches; restarts whenever the card's exit changes.
  nextSearchAt: number | null;
}

/** The slice of AppState a status update carries. */
export interface ModeAppState {
  availableDestinations: Destination[];
  destinations: Record<string, DestinationState>;
  connection: Connection;
  probes: ProbeView[];
  // The service's recently connected exits, newest first.
  recent: string[];
}

export interface DestinationModeSettings {
  preferredLocation: string | null;
}

export type UserInputEvent =
  | { type: "listOpened" }
  // the exit cost view opening on Connect, and closing however it closes
  | { type: "confirmOpened" }
  | { type: "confirmClosed" }
  // picked === null is a cancel; an id is the destination chosen from the list
  | { type: "listClosed"; picked: string | null }
  // the list's Auto row: drop the manual pick; the last status lets auto's pick land at once
  | { type: "autoResumed"; status: ModeAppState | null }
  // `auto` says whose pick a switch is; without it the mode it comes from decides
  | { type: "connectIssued"; id: string; auto?: boolean };

export interface DestinationModeHandle {
  model: SolidStore<DestinationMode>;
  // Called once per new backend status — see appStore.ts's processStatusResponse.
  applyStatusUpdate: (status: ModeAppState) => void;
  // Called once per user action (pick from list, connect, ...).
  applyUserInput: (event: UserInputEvent) => void;
  // Clears pending timers and reinitializes the model in place — e.g. after a critical error.
  reset: (settings: DestinationModeSettings) => void;
}

function initialModel(settings: DestinationModeSettings): DestinationMode {
  return {
    active: null,
    mode: { mode: "auto", pending: null },
    listOpen: false,
    confirming: false,
    preferredLocation: settings.preferredLocation,
    resumeLastSession: true,
    search: null,
    nextSearchAt: null,
  };
}

function liveIdOf(status: ModeAppState): string | null {
  return connectionDestination(status.connection);
}

/** The only way a destination becomes active, so the preferred shot can never be missed. */
function makeActive(draft: DestinationMode, id: string): void {
  if (draft.active !== id) {
    draft.search = null;
    draft.nextSearchAt = Date.now() + AUTO_SEARCH_INTERVAL_MS;
  }
  draft.active = id;
  if (draft.preferredLocation === id) draft.preferredLocation = null;
}

function arm(draft: DestinationMode, candidateId: string): void {
  draft.mode = {
    mode: "auto",
    pending: {
      candidateId,
      countdownEndsAt: Date.now() + SWITCH_COUNTDOWN_MS,
    },
  };
}

/** Exits worth a quick probe: connectable, with a path at least as good as the card's. */
function searchPool(
  status: ModeAppState,
  activeId: string,
  context: RankContext,
): string[] {
  const ours = status.destinations[activeId]?.route_health?.percent_of_best ??
    0;
  return status.availableDestinations
    .map((d) => d.id)
    .filter((id) => {
      const state = status.destinations[id];
      const percent = state?.route_health?.percent_of_best ?? null;
      const scoresAtLeastOurs = percent !== null && percent >= ours;
      return id !== activeId && scoresAtLeastOurs &&
        isSelectable(state, context);
    });
}

type SearchOutcome = "waiting" | "faster" | "not_faster";

/** Quick-probe time against the card probe's ping; a result older than the round only counts while fresh. */
function searchOutcome(
  status: ModeAppState,
  search: AutoSearch,
  cardPingRtt: number,
  context: RankContext,
  now: number,
): SearchOutcome {
  const state = status.destinations[search.candidateId];
  const quick = state?.route_health?.quick_probe ?? null;
  const timedOut = now - search.startedAt >= QUICK_PROBE_TIMEOUT_MS;
  if (quick === null || quick.type === "checking") {
    return timedOut ? "not_faster" : "waiting";
  }
  const isFresh = now - quick.checked_at < QUICK_PROBE_FRESH_MS;
  if (!isFresh) return timedOut ? "not_faster" : "waiting";
  if (quick.type === "failed") return "not_faster";
  const isClear = quickProbeVerdict(state, context, now).kind === "clear";
  const isFaster = quick.status_rtt < cardPingRtt;
  return isClear && isFaster ? "faster" : "not_faster";
}

const SELECTED: SelectedMode = { mode: "selected" };
const AUTO_IDLE: AutoMode = { mode: "auto", pending: null };

/** A tunnel coming up keeps whether auto was on, so leaving it can resume that. */
function liveFrom(mode: Mode): LiveMode {
  return {
    mode: "live",
    auto: mode.mode === "live" ? mode.auto : mode.mode === "auto",
  };
}

/** Deadlines are truth: a pending past its deadline has already switched, so dropping it must commit it. */
function commitDuePending(draft: DestinationMode): void {
  if (draft.mode.mode !== "auto" || draft.mode.pending === null) return;
  const { candidateId, countdownEndsAt } = draft.mode.pending;
  const now = Date.now();
  if (now < countdownEndsAt) return;
  const sleptThrough = now - countdownEndsAt > STATUS_POLL_MS;
  if (!sleptThrough) makeActive(draft, candidateId);
  draft.mode = AUTO_IDLE;
}

/** Auto's pick: preferred outranks the sort head while unspent and ready — it is an input, not a transition. */
export function autoCandidate(
  status: ModeAppState,
  preferredLocation: string | null,
): string | null {
  const context = rankContext(status);
  if (
    preferredLocation !== null &&
    isReady(status.destinations[preferredLocation], context)
  ) {
    return preferredLocation;
  }
  return sortByGrade(status.destinations, context)[0]?.id ?? null;
}

/** `random` picks among equally scored exits; tests pass a fixed one. */
export function createDestinationMode(
  settings: DestinationModeSettings,
  random: () => number = Math.random,
): DestinationModeHandle {
  const [model, setModel] = createStore<DestinationMode>(
    initialModel(settings),
  );

  let pendingTimer: ReturnType<typeof setTimeout> | undefined;

  // A working copy every transition mutates; `mode` is replaced, never edited in place.
  function draftOf(): DestinationMode {
    return { ...model };
  }

  function commit(draft: DestinationMode): void {
    setModel(draft);
    syncTimers();
  }

  // Timers are derived from the deadlines rather than set alongside them, so no path can forget one.
  function syncTimers(): void {
    clearTimeout(pendingTimer);
    pendingTimer = undefined;

    const mode = model.mode;
    if (mode.mode === "auto" && mode.pending !== null) {
      const delay = Math.max(0, mode.pending.countdownEndsAt - Date.now());
      pendingTimer = setTimeout(onSwitchDeadline, delay);
    }
  }

  function onSwitchDeadline(): void {
    const draft = draftOf();
    if (draft.mode.mode !== "auto" || draft.mode.pending === null) return;
    // an early wake-up is not the deadline, so re-arm instead of letting it pass silently
    if (Date.now() < draft.mode.pending.countdownEndsAt) {
      syncTimers();
      return;
    }
    // the same clock rules as every other path: a slept-through pending is discarded, not committed
    commitDuePending(draft);
    commit(draft);
  }

  /** No countdown: there is nothing to switch away from until something is active. */
  function coldStart(
    draft: DestinationMode,
    status: ModeAppState,
    candidate: string | null,
  ): void {
    const last = draft.resumeLastSession ? (status.recent[0] ?? null) : null;
    // consulted once per app launch, whether or not it can be used
    draft.resumeLastSession = false;
    const offered = last !== null &&
      status.availableDestinations.some((d) => d.id === last);
    const promoted = offered ? last : candidate;
    if (promoted === null) return;
    makeActive(draft, promoted);
    // where we left off is the user's last choice, so auto may not switch it away
    if (offered) draft.mode = SELECTED;
  }

  function applyAuto(draft: DestinationMode, status: ModeAppState): void {
    // the clock decides the commit, not the timer that may never have run
    commitDuePending(draft);
    const pending = draft.mode.mode === "auto" ? draft.mode.pending : null;
    draft.mode = { mode: "auto", pending };

    if (draft.active === null) {
      // a countdown switches away from something; cold start has nothing to switch away from
      draft.mode = AUTO_IDLE;
      coldStart(draft, status, autoCandidate(status, draft.preferredLocation));
      return;
    }
    const context = rankContext(status);
    if (pending !== null) {
      const stillSelectable = isSelectable(
        status.destinations[pending.candidateId],
        context,
      );
      if (!stillSelectable) draft.mode = AUTO_IDLE;
      return;
    }
    const preferred = draft.preferredLocation;
    const preferredIsWaiting = preferred !== null &&
      preferred !== draft.active &&
      isReady(status.destinations[preferred], context);
    if (preferredIsWaiting) {
      arm(draft, preferred);
      return;
    }
    search(draft, status, draft.active, context);
  }

  /** One round every AUTO_SEARCH_INTERVAL_MS: a random exit scoring at least ours, switched to if its quick probe beats our probe's ping. */
  function search(
    draft: DestinationMode,
    status: ModeAppState,
    activeId: string,
    context: RankContext,
  ): void {
    const now = Date.now();
    const isDue = draft.nextSearchAt !== null && now >= draft.nextSearchAt;
    if (draft.search === null && !isDue) return;
    const endRound = () => {
      draft.search = null;
      draft.nextSearchAt = now + AUTO_SEARCH_INTERVAL_MS;
    };
    const cardProbe = probeFor(status.probes, activeId);
    const cardPingRtt = cardProbe?.state === "ready"
      ? cardProbe.ping_rtt
      : null;
    if (cardPingRtt === null) {
      endRound();
      return;
    }
    if (draft.search === null) {
      const pool = searchPool(status, activeId, context);
      if (pool.length === 0) {
        endRound();
        return;
      }
      const candidateId = pool[Math.floor(random() * pool.length)];
      draft.search = { candidateId, startedAt: now };
    }
    const outcome = searchOutcome(
      status,
      draft.search,
      cardPingRtt,
      context,
      now,
    );
    if (outcome === "waiting") return;
    const candidateId = draft.search.candidateId;
    endRound();
    if (outcome === "faster") arm(draft, candidateId);
  }

  function applyStatusUpdate(status: ModeAppState): void {
    const draft = draftOf();
    const offered = new Set(status.availableDestinations.map((d) => d.id));

    if (draft.active !== null && !offered.has(draft.active)) {
      draft.active = null;
    }

    const liveId = liveIdOf(status);
    if (liveId !== null) {
      const enteringLive = draft.mode.mode !== "live";
      makeActive(draft, liveId);
      draft.mode = liveFrom(draft.mode);
      // only a connection that surprises us closes the list; one opened over live stays
      if (enteringLive) draft.listOpen = false;
      draft.confirming = false;
      draft.search = null;
      commit(draft);
      return;
    }

    if (draft.mode.mode === "live") {
      draft.mode = draft.active === null || draft.mode.auto
        ? AUTO_IDLE
        : SELECTED;
      commit(draft);
      return;
    }

    // a mode whose subject the prune removed cannot survive it
    if (draft.active === null && draft.mode.mode === "selected") {
      draft.mode = AUTO_IDLE;
    }
    if (
      draft.mode.mode === "auto" && draft.mode.pending !== null &&
      !offered.has(draft.mode.pending.candidateId)
    ) {
      draft.mode = AUTO_IDLE;
    }

    if (draft.listOpen || draft.confirming) {
      if (draft.active !== null) {
        commit(draft);
        return;
      }
      // nothing left to suspend over
      draft.listOpen = false;
      draft.confirming = false;
    }

    // only auto switches; a selection holds
    if (draft.mode.mode === "selected") {
      commit(draft);
      return;
    }

    applyAuto(draft, status);
    commit(draft);
  }

  function applyUserInput(event: UserInputEvent): void {
    const draft = draftOf();
    switch (event.type) {
      case "listOpened":
        draft.listOpen = true;
        draft.search = null;
        commitDuePending(draft);
        if (draft.mode.mode === "auto") draft.mode = AUTO_IDLE;
        break;
      case "confirmOpened":
        draft.confirming = true;
        draft.search = null;
        commitDuePending(draft);
        if (draft.mode.mode === "auto") draft.mode = AUTO_IDLE;
        break;
      case "confirmClosed":
        draft.confirming = false;
        break;
      case "listClosed":
        draft.listOpen = false;
        if (event.picked !== null) {
          makeActive(draft, event.picked);
          // a connect issued on the way out stays live, now as the user's pick
          draft.mode = draft.mode.mode === "live"
            ? { mode: "live", auto: false }
            : SELECTED;
        }
        break;
      case "autoResumed": {
        draft.listOpen = false;
        // a live tunnel is never switched; it only resumes auto once it ends
        if (draft.mode.mode === "live") {
          draft.mode = { mode: "live", auto: true };
          break;
        }
        draft.mode = AUTO_IDLE;
        // the user asked for auto's pick, so it needs no countdown
        const status = event.status;
        const candidate = status &&
          autoCandidate(status, draft.preferredLocation);
        if (
          candidate &&
          isReady(status.destinations[candidate], rankContext(status))
        ) {
          makeActive(draft, candidate);
        }
        break;
      }
      case "connectIssued":
        // we are ahead of the service; the next status response is expected to confirm
        draft.confirming = false;
        draft.search = null;
        draft.mode = event.auto === undefined
          ? liveFrom(draft.mode)
          : { mode: "live", auto: event.auto };
        makeActive(draft, event.id);
        break;
    }
    commit(draft);
  }

  function reset(newSettings: DestinationModeSettings): void {
    setModel(initialModel(newSettings));
    syncTimers();
  }

  return {
    model,
    applyStatusUpdate,
    applyUserInput,
    reset,
  };
}

/** The one reader of what we are on: past the deadline the candidate has won, unless it is stale enough that the next status update will discard it. */
export function effectiveActive(
  model: DestinationMode,
  now: number,
): string | null {
  if (model.mode.mode !== "auto" || model.mode.pending === null) {
    return model.active;
  }
  const { candidateId, countdownEndsAt } = model.mode.pending;
  if (now < countdownEndsAt || now - countdownEndsAt > STATUS_POLL_MS) {
    return model.active;
  }
  return candidateId;
}

/** Which label the card wears — "Current Best Location" is auto's own word, so a selection never wears it. */
export function cardPhase(model: DestinationMode): CardPhase {
  if (model.mode.mode === "live") return "connecting";
  // a candidate means the active destination is no longer provably best
  return model.mode.mode === "auto" && model.mode.pending === null
    ? "auto"
    : "selected";
}
