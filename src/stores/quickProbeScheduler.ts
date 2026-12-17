import type { ModeAppState } from "./destinationMode.ts";
import type { RouteHealthView } from "@src/services/vpnService.ts";
import {
  hasRoute,
  isConnectRefused,
  rankedStates,
} from "@src/utils/destinations.ts";

/** While the list is open, a result younger than this is not redone; what makes the loop cycle instead of spin. */
export const QUICK_PROBE_LIST_REPROBE_MS = 60_000;
/** Past the daemon's own 30 s budget: a lost result is abandoned by the clock. */
export const QUICK_PROBE_TIMEOUT_MS = 35_000;

export interface QuickProbeSchedule {
  inFlight: { id: string; issuedAt: number } | null;
}

export const IDLE_SCHEDULE: QuickProbeSchedule = { inFlight: null };

/** Runs on every status update while the list is open; `issue` is the quick probe to send, if any. */
export function nextQuickProbe(
  schedule: QuickProbeSchedule,
  status: ModeAppState,
  activeId: string | null,
  now: number,
): { schedule: QuickProbeSchedule; issue: string | null } {
  // A probe reports on its exit and adopts a running check's session: skip it, never wait on it.
  const isProbed = (id: string) =>
    id === activeId || status.probes.some((p) => p.destination === id);
  const isWaiting = schedule.inFlight !== null &&
    !isProbed(schedule.inFlight.id) &&
    !isDone(schedule.inFlight, status, now);
  if (isWaiting) return { schedule, issue: null };
  const next = rankedStates(status)
    .map((state) => state.destination.id)
    .find((id) => !isProbed(id) && isCandidate(status, id, now));
  if (next === undefined) return { schedule: IDLE_SCHEDULE, issue: null };
  return { schedule: { inFlight: { id: next, issuedAt: now } }, issue: next };
}

/** The daemon's immediate reply: a refusal frees the slot, an acceptance waits for status. */
export function quickProbeAnswered(
  schedule: QuickProbeSchedule,
  id: string,
  accepted: boolean,
): QuickProbeSchedule {
  if (accepted || schedule.inFlight?.id !== id) return schedule;
  return IDLE_SCHEDULE;
}

function isDone(
  inFlight: { id: string; issuedAt: number },
  status: ModeAppState,
  now: number,
): boolean {
  if (now - inFlight.issuedAt >= QUICK_PROBE_TIMEOUT_MS) return true;
  const probe = status.destinations[inFlight.id]?.route_health?.quick_probe;
  if (!probe) return false;
  return probe.checked_at >= inFlight.issuedAt;
}

/** The daemon refuses unroutable exits and running checks; a fresh result is not worth redoing. */
function isCandidate(status: ModeAppState, id: string, now: number): boolean {
  const health = status.destinations[id]?.route_health;
  if (!health) return false;
  const canCheck = hasRoute(health.state) && !isConnectRefused(health.state);
  if (!canCheck || health.quick_probing_since !== null) return false;
  const checkedAt = lastCheckedAt(health);
  if (checkedAt === null) return true;
  return now - checkedAt >= QUICK_PROBE_LIST_REPROBE_MS;
}

/** A probe's ping lands in the score too, so an exit just warmed by hover counts as fresh. */
function lastCheckedAt(health: RouteHealthView): number | null {
  const rtt = health.quality?.inputs.find((i) => i.kind === "status_rtt_ms");
  const byScore = rtt?.measured_at ?? null;
  const byQuickProbe = health.quick_probe?.checked_at ?? null;
  if (byScore === null) return byQuickProbe;
  if (byQuickProbe === null) return byScore;
  return Math.max(byScore, byQuickProbe);
}
