import { connectionDestination } from "@src/services/vpnService.ts";
import {
  type DestinationMode,
  effectiveActive,
  type ModeAppState,
} from "./destinationMode.ts";

// Long enough that sweeping the pointer across rows sends nothing.
export const HOVER_WARM_MS = 300;
// Pace of a repeated command while the daemon is still starting or lost ours.
export const PROBE_RETRY_MS = 5_000;

export type ProbeCommand = { type: "probe"; id: string } | { type: "unprobe" };

/** The command that brings the daemon's user probe to its target, if any; see docs/destinationMode.md, Probing. */
export function nextProbeCommand(input: {
  mode: DestinationMode;
  warm: string | null;
  status: ModeAppState;
  last: { command: ProbeCommand; at: number } | null;
  now: number;
}): ProbeCommand | null {
  const { mode, warm, status, last, now } = input;
  const command = wantedCommand(mode, warm, status, now);
  if (command === null) return null;
  const isRepeat = last !== null && isSameCommand(last.command, command) &&
    now - last.at < PROBE_RETRY_MS;
  return isRepeat ? null : command;
}

function wantedCommand(
  mode: DestinationMode,
  warm: string | null,
  status: ModeAppState,
  now: number,
): ProbeCommand | null {
  const liveId = connectionDestination(status.connection);
  const isProbed = (id: string) =>
    status.probes.some((p) => p.destination === id);

  const target = probeTarget(mode, warm, liveId, now);
  if (target !== null) {
    return isProbed(target) ? null : { type: "probe", id: target };
  }
  // the connection probes its own exit, so any other probe is our leftover user probe
  const isLive = mode.mode.mode === "live";
  const hasUserProbe = status.probes.some((p) => p.destination !== liveId);
  return isLive && hasUserProbe ? { type: "unprobe" } : null;
}

function probeTarget(
  mode: DestinationMode,
  warm: string | null,
  liveId: string | null,
  now: number,
): string | null {
  const isWarming = mode.listOpen && warm !== null && warm !== liveId;
  if (isWarming) return warm;
  if (mode.mode.mode === "live") return null;
  return effectiveActive(mode, now);
}

function isSameCommand(a: ProbeCommand, b: ProbeCommand): boolean {
  if (a.type === "unprobe" || b.type === "unprobe") return a.type === b.type;
  return a.id === b.id;
}
