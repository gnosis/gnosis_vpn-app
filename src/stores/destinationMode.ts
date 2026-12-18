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
  barsFor,
  bestExit,
  type CardPhase,
  exitQuality,
  isChecked,
  isSelectable,
  type RankContext,
  rankContext,
  rankedStates,
} from "@src/utils/destinations.ts";

// Countdown before auto switches the card to a better destination
export const SWITCH_COUNTDOWN_MS = 5_000;
/** Auto redoes a failed or full check this old; the daemon keeps one until the next. */
export const BLOCKED_RECHECK_MS = 15 * 60_000;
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
  // The better exit auto wants checked; appStore issues its quick probe.
  quickProbe: string | null;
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
    quickProbe: null,
  };
}

function liveIdOf(status: ModeAppState): string | null {
  return connectionDestination(status.connection);
}

/** The only way a destination becomes active, so the preferred shot can never be missed. */
function makeActive(draft: DestinationMode, id: string): void {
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

/** Auto's pick: preferred outranks the daemon's best while unspent and selectable — it is an input, not a transition. */
export function autoCandidate(
  status: ModeAppState,
  preferredLocation: string | null,
): string | null {
  const context = rankContext(status);
  if (
    preferredLocation !== null &&
    isSelectable(status.destinations[preferredLocation], context)
  ) {
    return preferredLocation;
  }
  return bestExit(status, context);
}

/** Unscored counts as zero, so any scored exit beats it. */
function scoreOf(state: DestinationState | undefined): number {
  return exitQuality(state)?.score ?? 0;
}

function barsOf(state: DestinationState | undefined): number {
  const score = exitQuality(state)?.score ?? null;
  return score === null ? 0 : barsFor(score);
}

/** The daemon's first other selectable exit that passes `beatsOurs`. */
function firstBetter(
  status: ModeAppState,
  activeId: string,
  context: RankContext,
  beatsOurs: (state: DestinationState) => boolean,
): string | null {
  const better = rankedStates(status).find((state) => {
    const isOther = state.destination.id !== activeId;
    return isOther && beatsOurs(state) && isSelectable(state, context);
  });
  return better?.destination.id ?? null;
}

/** A failed or full exit has no score, so only a re-check brings it back into auto's pool. */
function staleBlocked(
  status: ModeAppState,
  activeId: string,
  now: number,
): string | null {
  const stale = rankedStates(status).find((state) => {
    const id = state.destination.id;
    const health = state.route_health;
    if (id === activeId || !health || health.quick_probe === null) return false;
    const isBlocked = health.state.type === "check_failed" ||
      health.state.type === "full";
    const isProbed = status.probes.some((p) => p.destination === id);
    const age = now - health.quick_probe.checked_at;
    return isBlocked && !isProbed && age >= BLOCKED_RECHECK_MS;
  });
  return stale?.destination.id ?? null;
}

export function createDestinationMode(
  settings: DestinationModeSettings,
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
      isSelectable(status.destinations[preferred], context);
    if (preferredIsWaiting) {
      arm(draft, preferred);
      return;
    }
    search(draft, status, draft.active, context);
  }

  /** Arm toward a checked exit a bar above, else ask for a check of a higher-scoring one. */
  function search(
    draft: DestinationMode,
    status: ModeAppState,
    activeId: string,
    context: RankContext,
  ): void {
    const ours = status.destinations[activeId];
    // a switch needs a checked exit a whole bar above, so a few points never move the card
    const armTo = firstBetter(
      status,
      activeId,
      context,
      (state) => isChecked(state) && barsOf(state) > barsOf(ours),
    );
    if (armTo !== null) {
      arm(draft, armTo);
      return;
    }
    // a higher score only earns a check
    const probeTo = firstBetter(
      status,
      activeId,
      context,
      (state) => !isChecked(state) && scoreOf(state) > scoreOf(ours),
    );
    draft.quickProbe = probeTo ?? staleBlocked(status, activeId, Date.now());
  }

  function applyStatusUpdate(status: ModeAppState): void {
    const draft = draftOf();
    // recomputed on every status, so a request never outlives the state that made it
    draft.quickProbe = null;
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
        draft.quickProbe = null;
        commitDuePending(draft);
        if (draft.mode.mode === "auto") draft.mode = AUTO_IDLE;
        break;
      case "confirmOpened":
        draft.confirming = true;
        draft.quickProbe = null;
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
        const status = event.status;
        if (status === null) break;
        // the row named the best exit, so the user chose it over the preferred one
        draft.preferredLocation = null;
        // the user asked for auto's pick, so it needs no countdown
        const best = bestExit(status, rankContext(status));
        if (best !== null) makeActive(draft, best);
        break;
      }
      case "connectIssued":
        // we are ahead of the service; the next status response is expected to confirm
        draft.confirming = false;
        draft.quickProbe = null;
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
