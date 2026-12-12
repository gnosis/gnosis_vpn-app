import {
  type Connection,
  connectionDestination,
  type Destination,
  type DestinationState,
  type ExitVersions,
  type LoadAvg,
  type Mode,
  type ProbeView,
  type QuickProbeCheck,
  type QuickProbeState,
  type RouteHealthState,
  type RouteHealthView,
  type SetModeResponse,
  type Slots,
} from "@src/services/vpnService.ts";

export function getPreferredAvailabilityChangeMessage(
  previous: Destination[],
  next: Destination[],
  preferredId: string | null,
): string | null {
  if (previous.length === 0) return null;
  if (!preferredId) return null;
  const previouslyHadPreferred = previous.some((d) => d.id === preferredId);
  const nowHasPreferred = next.some((d) => d.id === preferredId);
  if (previouslyHadPreferred === nowHasPreferred) return null;
  return nowHasPreferred
    ? `Preferred location ${preferredId} is available again.`
    : `Preferred location ${preferredId} currently unavailable.`;
}

/** Sort: eligible first, all others after; each A–Z by the name the list shows, then by full label. */
export function sortAlphaDestinations(
  available: Destination[],
  destinations: Record<string, DestinationState>,
  context: RankContext,
): Destination[] {
  return [...available].sort((a, b) => {
    const aReady = isReadyForDisplay(destinations[a.id], context);
    const bReady = isReadyForDisplay(destinations[b.id], context);
    if (aReady !== bReady) return aReady ? -1 : 1;
    return compareByName(a, b);
  });
}

/** A–Z by the name the list shows, then by full label. */
function compareByName(a: Destination, b: Destination): number {
  return exitDisplayName(a).localeCompare(exitDisplayName(b)) ||
    destinationLabel(a).localeCompare(destinationLabel(b));
}

/** What readiness and ranking need beyond the destination itself. */
export interface RankContext {
  probes: ProbeView[];
  liveId: string | null;
}

export const NO_CONTEXT: RankContext = { probes: [], liveId: null };

export function rankContext(status: {
  probes: ProbeView[];
  connection: Connection;
}): RankContext {
  return {
    probes: status.probes,
    liveId: connectionDestination(status.connection),
  };
}

/** The connection's or the user's probe on `id`, whichever runs there. */
export function probeFor(probes: ProbeView[], id: string): ProbeView | null {
  return probes.find((p) => p.destination === id) ?? null;
}

/** The service refuses a connect only here: a config change or an exit upgrade helps, waiting does not. */
export function isConnectRefused(state: RouteHealthState): boolean {
  return state.type === "not_allowed" || state.type === "incompatible";
}

/** Every phase past `no_route` sits on a walked path. */
export function hasRoute(state: RouteHealthState): boolean {
  return state.type !== "not_allowed" && state.type !== "no_route";
}

/** What was measured on the exit itself, by the live probe or a quick probe. */
export interface ExitData {
  slots: Slots;
  loadAvg: LoadAvg;
  rtt: number;
  checkedAt: number;
  versions: ExitVersions;
  apiVersion: string | null;
}

/** A running check keeps what it refreshes, so a re-check never blanks an exit; `checked_at` still ages. */
function lastQuickCheck(quick: QuickProbeState | null): QuickProbeCheck | null {
  if (quick === null) return null;
  if (quick.type === "checked") return quick;
  return quick.type === "checking" ? quick.last : null;
}

/** The newer of the probe's samples, in any state, and the last quick probe's. */
export function getExitData(
  state: DestinationState,
  probes: ProbeView[],
): ExitData | null {
  const fromProbe = probeExitData(probeFor(probes, state.destination.id));
  const fromQuick = quickExitData(state.route_health?.quick_probe ?? null);
  if (fromProbe === null) return fromQuick;
  if (fromQuick === null) return fromProbe;
  return fromQuick.checkedAt > fromProbe.checkedAt ? fromQuick : fromProbe;
}

function probeExitData(probe: ProbeView | null): ExitData | null {
  if (!probe?.load || !probe.versions) return null;
  if (probe.ping_rtt === null || probe.checked_at === null) return null;
  return {
    slots: probe.load.slots,
    loadAvg: probe.load.load_avg,
    rtt: probe.ping_rtt,
    checkedAt: probe.checked_at,
    versions: probe.versions,
    apiVersion: probe.api_version,
  };
}

function quickExitData(quick: QuickProbeState | null): ExitData | null {
  const check = lastQuickCheck(quick);
  if (check === null) return null;
  return {
    slots: check.load.slots,
    loadAvg: check.load.load_avg,
    rtt: check.status_rtt,
    checkedAt: check.checked_at,
    versions: check.versions,
    apiVersion: check.api_version,
  };
}

/** Slots free for us — our own session must not count against the destination we are on. */
export function freeSlots(
  state: DestinationState,
  context: RankContext,
): number | null {
  const exit = getExitData(state, context.probes);
  if (exit === null) return null;
  const occupiedByUs = state.destination.id === context.liveId ? 1 : 0;
  return exit.slots.available + occupiedByUs;
}

/** Not full once the exit has been measured; unmeasured passes on the route alone. */
function hasFreeSlot(state: DestinationState, context: RankContext): boolean {
  const free = freeSlots(state, context);
  return free === null || free > 0;
}

/** What the user may pick: the daemon waits out every routed phase it does not refuse, but a full exit can only fail. */
export function isSelectable(
  state: DestinationState | undefined,
  context: RankContext,
): boolean {
  const phase = state?.route_health?.state;
  if (!state || !phase) return false;
  if (!hasRoute(phase) || isConnectRefused(phase)) return false;
  // the probe counts our own slot, so the exit we are on never reads full to us
  const isFullToUs = phase.type === "full" &&
    state.destination.id !== context.liveId;
  return !isFullToUs && hasFreeSlot(state, context);
}

/** An exit whose probe or quick probe got no answer. */
export const NOT_RESPONDING = "Not responding";

/** What a list row may offer: a button only once a check found nothing that blocks a connect. */
export type QuickProbeVerdict =
  | { kind: "probing" }
  | { kind: "unmeasured" }
  | { kind: "blocked"; reason: string }
  | { kind: "clear" };

/** Why `isSelectable` refuses this exit, or null when it may be picked. */
function connectBlocker(
  state: DestinationState,
  health: RouteHealthView,
  context: RankContext,
): string | null {
  if (isSelectable(state, context)) return null;
  const phase = health.state;
  // past the service's own gates, isSelectable refuses only a missing slot
  const isAccepted = hasRoute(phase) && !isConnectRefused(phase);
  if (isAccepted) return "Full";
  return formatRouteHealthPhase(phase, health.walked_at, null);
}

/** `walked_at` null means no graph walk yet, which tells "Checking…" apart from "No route". */
export function formatRouteHealthPhase(
  state: RouteHealthState,
  walked_at: number | null,
  exit: ExitData | null,
): string {
  switch (state.type) {
    case "not_allowed":
      return "Connection not allowed";
    case "incompatible":
      return "Incompatible server version";
    case "no_route":
      return walked_at === null ? "Checking…" : "No route";
    case "full":
      return "Full";
    case "probing":
      return "Checking…";
    case "check_failed":
      return NOT_RESPONDING;
    case "routable":
    case "ready":
      if (exit !== null && exit.slots.available <= 0) return "Full";
      return "Ready to connect";
  }
}

/** The list treats an older quick-probe result as never taken. */
export const QUICK_PROBE_MAX_AGE_MS = 5 * 60_000;

/** Drops quick-probe results past QUICK_PROBE_MAX_AGE_MS; a running check stays, without a stale `last`. */
export function forgetStaleQuickProbe(
  state: DestinationState | undefined,
  now: number,
): DestinationState | undefined {
  const health = state?.route_health;
  const quick = health?.quick_probe ?? null;
  if (!state || !health || quick === null) return state;
  const isFresh = (checkedAt: number) =>
    now - checkedAt < QUICK_PROBE_MAX_AGE_MS;
  let kept: QuickProbeState | null;
  if (quick.type === "checking") {
    const lastIsFresh = quick.last !== null &&
      isFresh(quick.last.checked_at);
    kept = { ...quick, last: lastIsFresh ? quick.last : null };
  } else {
    kept = isFresh(quick.checked_at) ? quick : null;
  }
  return { ...state, route_health: { ...health, quick_probe: kept } };
}

/** A re-check keeps the verdict of the result it refreshes, so a row's button does not flicker. */
export function quickProbeVerdict(
  current: DestinationState | undefined,
  context: RankContext,
  now: number,
): QuickProbeVerdict {
  const state = forgetStaleQuickProbe(current, now);
  const health = state?.route_health;
  if (!state || !health) return { kind: "unmeasured" };
  const blocker = connectBlocker(state, health, context);
  if (blocker !== null) return { kind: "blocked", reason: blocker };
  // the probe's own failure is current, so it outranks any earlier success
  if (health.state.type === "check_failed") {
    return { kind: "blocked", reason: NOT_RESPONDING };
  }
  // a failed quick probe counts unless the probe answered after it
  const quick = health.quick_probe;
  const probeAnsweredAt =
    probeFor(context.probes, state.destination.id)?.checked_at ?? null;
  const quickFailedLast = quick?.type === "failed" &&
    (probeAnsweredAt === null || quick.checked_at > probeAnsweredAt);
  if (quickFailedLast) {
    return { kind: "blocked", reason: NOT_RESPONDING };
  }
  const exit = getExitData(state, context.probes);
  if (exit === null) {
    const isProbed = probeFor(context.probes, state.destination.id) !== null;
    return isProbed ? { kind: "probing" } : { kind: "unmeasured" };
  }
  if (exit.apiVersion === null) {
    return { kind: "blocked", reason: "Incompatible server version" };
  }
  return { kind: "clear" };
}

/** Why the card's Connect waits, naming the pending step; an earlier result keeps it through a re-check. */
export function cardConnectBlocker(
  state: DestinationState | undefined,
  context: RankContext,
  now: number,
): string | null {
  const health = state?.route_health;
  if (!state || !health) return "Waiting for route information";
  const neverWalked = health.state.type === "no_route" &&
    health.walked_at === null;
  if (neverWalked) return "Looking for a route to this location";
  const verdict = quickProbeVerdict(state, context, now);
  if (verdict.kind === "blocked") return verdict.reason;
  if (verdict.kind === "clear") return null;
  return pendingProbeStep(probeFor(context.probes, state.destination.id));
}

/** The first check the probe still owes, in the order it runs them. */
function pendingProbeStep(probe: ProbeView | null): string {
  if (probe === null) return "Not checked yet";
  if (probe.state === "opening") return "Connecting to the exit";
  if (probe.state === "reopening") return "Reconnecting to the exit";
  if (probe.versions === null) return "Waiting for the exit's version";
  if (probe.ping_rtt === null) return "Measuring latency";
  if (probe.load === null) return "Waiting for the exit's free slots";
  return "Not checked yet";
}

/** Connectable right now: selectable, and the daemon has graded its path. */
export function isReady(
  state: DestinationState | undefined,
  context: RankContext,
): boolean {
  const isGraded = (state?.route_health?.percent_of_best ?? null) !== null;
  return isGraded && isSelectable(state, context);
}

/** What the list may present as usable — the destination we are on always qualifies. */
export function isReadyForDisplay(
  state: DestinationState | undefined,
  context: RankContext,
): boolean {
  if (!state) return false;
  return state.destination.id === context.liveId || isReady(state, context);
}

export type RouteGrade =
  | { kind: "graded"; bars: 1 | 2 | 3 | 4; percentOfBest: number }
  | { kind: "unmeasured" }
  | { kind: "none" };

/** Cuts just above the path planner's latency factors (0.7, 0.3, 0.15): one more slow hop drops one bar. */
function barsFor(percentOfBest: number): 1 | 2 | 3 | 4 {
  if (percentOfBest >= 90) return 4;
  if (percentOfBest >= 60) return 3;
  if (percentOfBest >= 25) return 2;
  return 1;
}

/** Bars relative to the best exit, so the top exit always has four. */
export function routeGrade(
  state: DestinationState | undefined,
  context: RankContext,
): RouteGrade {
  if (!state || !isSelectable(state, context)) return { kind: "none" };
  const percentOfBest = state.route_health?.percent_of_best ?? null;
  if (percentOfBest === null) return { kind: "unmeasured" };
  return { kind: "graded", bars: barsFor(percentOfBest), percentOfBest };
}

/** Lower is better: most bars first, then unmeasured, ungraded last. */
export function gradeRank(
  state: DestinationState | undefined,
  context: RankContext,
): number {
  const grade = routeGrade(state, context);
  switch (grade.kind) {
    case "graded":
      return 4 - grade.bars;
    case "unmeasured":
      return 4;
    case "none":
      return 5;
  }
}

/** The one order for the Quality tab, auto, startup and quick probes: by grade, A–Z within a grade. */
export function sortByGrade(
  destinations: Record<string, DestinationState>,
  context: RankContext,
): Destination[] {
  return Object.values(destinations)
    .map((state) => ({
      destination: state.destination,
      rank: gradeRank(state, context),
    }))
    .sort((a, b) =>
      a.rank - b.rank || compareByName(a.destination, b.destination)
    )
    .map(({ destination }) => destination);
}

/** Text for an exit that shows no grade bars; bars alone speak for a graded one. */
export function routeGradeLabel(grade: RouteGrade): string {
  return grade.kind === "unmeasured" ? "Not measured yet" : "";
}

/** The exit list's name for an exit: a configured exit's id, else its country, else its title. */
export function exitDisplayName(d: Destination): string {
  return d.names.display_name;
}

/** The country, when the exit's name is not already it. */
export function exitSecondaryCountry(d: Destination): string | null {
  const country = d.names.country;
  return country === d.names.display_name ? null : country;
}

/** Tells apart exits that share a country. */
export function exitShortId(d: Destination): string {
  return d.names.short_id;
}

/** The list's rows: usable exits and `current`, all matching `query`; the first `limit` unless searching. */
export function pickerRows(
  sorted: Destination[],
  options: {
    query: string;
    // the tunnel's exit is listed whether usable or not
    current: Destination | null;
    // pinned, `current` leads outside the limit; else it keeps its sorted place, if the limit reaches it
    pinCurrent: boolean;
    isUsable: (id: string) => boolean;
    limit: number | null;
  },
): Destination[] {
  const q = options.query.trim().toLowerCase();
  const matches = (d: Destination) =>
    destinationSearchText(d).toLowerCase().includes(q);
  const currentId = options.current?.id;
  const listed = sorted.filter((d) =>
    d.id === currentId ? !options.pinCurrent : options.isUsable(d.id)
  );
  const shown = q
    ? listed.filter(matches)
    : options.limit === null
    ? listed
    : listed.slice(0, options.limit);
  const current = options.current;
  if (!options.pinCurrent || !current || (q && !matches(current))) {
    return shown;
  }
  return [current, ...shown];
}

/**
 * What a mode request leaves behind: the mode to reconnect in, and whether to save the setting,
 * which only follows a mode the service runs. `response` is null when the request failed. A switch while an earlier switch still waits
 * to reconnect keeps reconnecting, since that earlier switch is what ended the session.
 */
export function modeRequestOutcome(
  mode: Mode,
  response: SetModeResponse | null,
  sessionUp: boolean,
  pending: Mode | null,
): { reconnect: Mode | null; saveSetting: boolean } {
  if (response === "switching") {
    return {
      reconnect: sessionUp || pending !== null ? mode : null,
      saveSetting: true,
    };
  }
  return { reconnect: pending, saveSetting: response === "unchanged" };
}

/**
 * After a mode switch ended a session: the Auto pick, once the status shows the requested mode
 * and one of its exits is ready. The last session and the preferred exit belong to the old mode.
 */
export function modeSwitchReconnectTarget(
  pending: Mode | null,
  statusMode: Mode,
  destinations: Record<string, DestinationState>,
  context: RankContext,
): string | null {
  if (pending === null || pending !== statusMode) return null;
  return pickStartupTarget(destinations, null, null, context);
}

/** Connect-on-startup pick: where the last session left off, else the preferred location, else the best — each only while ready; the service probes it before connecting. */
export function pickStartupTarget(
  destinations: Record<string, DestinationState>,
  preferred: string | null,
  mostRecent: string | null,
  context: RankContext,
): string | null {
  if (mostRecent !== null && isReady(destinations[mostRecent], context)) {
    return mostRecent;
  }
  if (preferred !== null && isReady(destinations[preferred], context)) {
    return preferred;
  }
  const best = sortByGrade(destinations, context)
    .find((d) => isReady(destinations[d.id], context));
  return best?.id ?? null;
}

/** Whether a VPN session is live enough that switching destinations should
 * retarget it via connect() rather than just re-pointing the display. Includes
 * Disconnecting only when it still has a target — a plain disconnect has none. */
export function isVpnActive(
  vpnStatus: string,
  targetDestination: string | null,
): boolean {
  return vpnStatus === "Connected" || vpnStatus === "Connecting" ||
    vpnStatus === "Reconnecting" ||
    (vpnStatus === "Disconnecting" && targetDestination !== null);
}

/** The connect id and published name, as the exit's source combines them. */
export function destinationTitle(d: Destination): string {
  return d.names.title;
}

/** The exit's country as the client derived it; never the operator's claim. */
export function destinationCountry(d: Destination): string | null {
  return d.names.country;
}

/** Sanitized by the backend, like every published label. */
export function destinationDescription(d: Destination): string | null {
  return d.names.description;
}

export function destinationLabel(d: Destination): string {
  const title = destinationTitle(d);
  const country = destinationCountry(d);
  return country ? `${title} - ${country}` : title;
}

/** Label, description and the row's #short id, so a search tells apart exits that share a country. */
export function destinationSearchText(d: Destination): string {
  const description = destinationDescription(d);
  return [destinationLabel(d), description, `#${exitShortId(d)}`]
    .filter((part) => part)
    .join(" ");
}

/** Every value is config's: nothing was discovered for this destination. */
export function isConfigOnly(d: Destination): boolean {
  return d.source === "configured";
}

export function destinationLabelById(
  id: string,
  available: Destination[],
): string {
  const dest = available.find((d) => d.id === id);
  return dest ? destinationLabel(dest) : `${id} (unavailable)`;
}

export type CardPhase = "auto" | "selected" | "connecting" | "uninitialized";

// "uninitialized" never reaches the card — it renders only once a destination is active —
// but this stays exhaustive over the real union instead of a narrowed duplicate of it.
export function cardTitle(phase: CardPhase): string {
  switch (phase) {
    case "auto":
      return "Current Best Location";
    case "selected":
      return "Selected Location";
    case "connecting":
      return "Current Location";
    case "uninitialized":
      return "";
  }
}
