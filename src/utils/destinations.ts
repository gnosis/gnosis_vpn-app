import {
  type Connection,
  connectionDestination,
  type Destination,
  type DestinationState,
  type ExitQuality,
  type ExitVersions,
  type LoadAvg,
  type Mode,
  type ProbeView,
  type QuickProbeState,
  type RouteHealthState,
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

/** The service refuses a connect only here; a kept incompatible verdict is re-checked by its probe. */
export function isConnectRefused(state: RouteHealthState): boolean {
  return state.type === "not_allowed";
}

/** Every phase past `no_route` sits on a walked path. */
export function hasRoute(state: RouteHealthState): boolean {
  return state.type !== "not_allowed" && state.type !== "no_route";
}

/** What was measured on the exit itself, by the live probe or a quick probe; shown, never judged. */
export interface ExitData {
  slots: Slots;
  loadAvg: LoadAvg;
  rtt: number;
  checkedAt: number;
  versions: ExitVersions;
  apiVersion: string | null;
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
  if (quick?.type !== "checked") return null;
  return {
    slots: quick.load.slots,
    loadAvg: quick.load.load_avg,
    rtt: quick.status_rtt,
    checkedAt: quick.checked_at,
    versions: quick.versions,
    apiVersion: quick.api_version,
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

/** The daemon's judgement of the exit; null for every phase that cannot lead to a connect. */
export function exitQuality(
  state: DestinationState | undefined,
): ExitQuality | null {
  return state?.route_health?.quality ?? null;
}

/** The score includes a round trip measured on the exit; the daemon drops checks past its own age limit. */
export function isChecked(state: DestinationState | undefined): boolean {
  const inputs = exitQuality(state)?.inputs ?? [];
  return inputs.some((input) =>
    input.kind === "status_rtt_ms" && input.value !== null
  );
}

/** What the user may pick: every exit the daemon scored. */
export function isSelectable(
  state: DestinationState | undefined,
  context: RankContext,
): boolean {
  if (!state) return false;
  if (exitQuality(state) !== null) return true;
  // holding the last slot must not make our own exit unpickable
  const isOurs = state.destination.id === context.liveId;
  return isOurs && state.route_health?.state.type === "full";
}

/** An exit whose probe or quick probe got no answer. */
export const NOT_RESPONDING = "Not responding";

/** What a list row may offer: a button only once a check found nothing that blocks a connect. */
export type QuickProbeVerdict =
  | { kind: "probing" }
  | { kind: "unmeasured" }
  | { kind: "blocked"; reason: string }
  | { kind: "clear" };

/** `walked_at` null means no graph walk yet, which tells "Checking…" apart from "No route". */
export function formatRouteHealthPhase(
  state: RouteHealthState,
  walked_at: number | null,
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
      return "Ready to connect";
  }
}

/** Reads the daemon's phase and score only; a re-check keeps the score it refreshes, so the button holds. */
export function quickProbeVerdict(
  state: DestinationState | undefined,
  context: RankContext,
): QuickProbeVerdict {
  const health = state?.route_health;
  if (!state || !health) return { kind: "unmeasured" };
  if (!isSelectable(state, context)) {
    const reason = formatRouteHealthPhase(health.state, health.walked_at);
    return { kind: "blocked", reason };
  }
  if (isChecked(state)) return { kind: "clear" };
  const isProbed = probeFor(context.probes, state.destination.id) !== null;
  return isProbed ? { kind: "probing" } : { kind: "unmeasured" };
}

/** Why the card's Connect waits, naming the pending step; a re-check keeps it. */
export function cardConnectBlocker(
  state: DestinationState | undefined,
  context: RankContext,
): string | null {
  const health = state?.route_health;
  if (!state || !health) return "Waiting for route information";
  const neverWalked = health.state.type === "no_route" &&
    health.walked_at === null;
  if (neverWalked) return "Looking for a route to this location";
  const verdict = quickProbeVerdict(state, context);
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

/** What the list may present as usable — the destination we are on always qualifies. */
export function isReadyForDisplay(
  state: DestinationState | undefined,
  context: RankContext,
): boolean {
  if (!state) return false;
  return state.destination.id === context.liveId ||
    isSelectable(state, context);
}

type Bars = 1 | 2 | 3 | 4;

/** Filled once checked, outlined before; blocked exits carry no score to draw. */
export type RouteGrade =
  | { kind: "confirmed" | "unconfirmed"; bars: Bars; quality: ExitQuality }
  | { kind: "blocked" };

export function barsFor(score: number): Bars {
  if (score >= 80) return 4;
  if (score >= 60) return 3;
  if (score >= 40) return 2;
  return 1;
}

/** Every exit's grade, from its own score alone. */
export function routeGrades(
  destinations: Record<string, DestinationState>,
): Record<string, RouteGrade> {
  const grades: Record<string, RouteGrade> = {};
  for (const [id, state] of Object.entries(destinations)) {
    const quality = exitQuality(state);
    if (quality === null) {
      grades[id] = { kind: "blocked" };
      continue;
    }
    const kind = isChecked(state) ? "confirmed" : "unconfirmed";
    grades[id] = { kind, bars: barsFor(quality.score), quality };
  }
  return grades;
}

/** Whether the rows still fall by bars, blocked last; score changes within a bar count keep the open list still. */
export function isSortedByGrade(
  ids: string[],
  grades: Record<string, RouteGrade>,
): boolean {
  const barsOf = (grade: RouteGrade) =>
    grade.kind === "blocked" ? 0 : grade.bars;
  for (let i = 1; i < ids.length; i++) {
    const above = grades[ids[i - 1]];
    const below = grades[ids[i]];
    if (above && below && barsOf(below) > barsOf(above)) return false;
  }
  return true;
}

/** The status slice that carries the daemon's order. */
export interface RankedStatus {
  availableDestinations: Destination[];
  destinations: Record<string, DestinationState>;
}

/** The daemon's order, best first; the record's key order is not it, since `reconcile` keeps old keys in place. */
export function rankedStates(status: RankedStatus): DestinationState[] {
  return status.availableDestinations
    .map((d) => status.destinations[d.id])
    .filter((state) => state !== undefined);
}

/** The daemon's first selectable exit; the list's Auto row names it. */
export function bestExit(
  status: RankedStatus,
  context: RankContext,
): string | null {
  const best = rankedStates(status).find((s) => isSelectable(s, context));
  return best?.destination.id ?? null;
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
 * After a mode switch ended a session: the daemon's top exit, once the status shows the requested mode
 * and one of its exits is selectable. The last session and the preferred exit belong to the old mode.
 */
export function modeSwitchReconnectTarget(
  pending: Mode | null,
  statusMode: Mode,
  status: RankedStatus,
  context: RankContext,
): string | null {
  if (pending === null || pending !== statusMode) return null;
  return pickStartupTarget(status, null, null, context);
}

/** Connect-on-startup pick: where the last session left off, else the preferred location, else the daemon's best — each only while selectable. */
export function pickStartupTarget(
  status: RankedStatus,
  preferred: string | null,
  mostRecent: string | null,
  context: RankContext,
): string | null {
  const isPickable = (id: string | null): id is string =>
    id !== null && isSelectable(status.destinations[id], context);
  if (isPickable(mostRecent)) return mostRecent;
  if (isPickable(preferred)) return preferred;
  return bestExit(status, context);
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
