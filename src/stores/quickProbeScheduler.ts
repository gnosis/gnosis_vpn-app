import type { ModeAppState } from "./destinationMode.ts";
import {
  hasRoute,
  isConnectRefused,
  rankContext,
  sortByGrade,
} from "@src/utils/destinations.ts";

/** Auto search takes a candidate's result younger than this as the round's answer. */
export const QUICK_PROBE_FRESH_MS = 30_000;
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
  const next = sortByGrade(status.destinations, rankContext(status))
    .map((d) => d.id)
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
  if (!probe || probe.type === "checking") return false;
  return probe.checked_at >= inFlight.issuedAt;
}

/** The daemon refuses unroutable exits and running checks; a fresh result is not worth redoing. */
function isCandidate(status: ModeAppState, id: string, now: number): boolean {
  const health = status.destinations[id]?.route_health;
  if (!health) return false;
  const canCheck = hasRoute(health.state) && !isConnectRefused(health.state);
  if (!canCheck) return false;
  const probe = health.quick_probe;
  if (probe === null) return true;
  if (probe.type === "checking") return false;
  return now - probe.checked_at >= QUICK_PROBE_LIST_REPROBE_MS;
}
