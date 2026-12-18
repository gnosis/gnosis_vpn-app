import { connectionDestination } from "@src/services/vpnService.ts";
import {
  type DestinationMode,
  effectiveActive,
  type ModeAppState,
} from "./destinationMode.ts";

// Pace of a repeated command while the daemon is still starting or lost ours.
export const PROBE_RETRY_MS = 5_000;

export type ProbeCommand = { type: "probe"; id: string } | { type: "unprobe" };

/** The command that brings the daemon's user probe to its target, if any; see docs/destinationMode.md, Probing. */
export function nextProbeCommand(input: {
  mode: DestinationMode;
  switchPreview: string | null;
  status: ModeAppState;
  last: { command: ProbeCommand; at: number } | null;
  now: number;
}): ProbeCommand | null {
  const { mode, switchPreview, status, last, now } = input;
  const command = wantedCommand(mode, switchPreview, status, now);
  if (command === null) return null;
  const isRepeat = last !== null && isSameCommand(last.command, command) &&
    now - last.at < PROBE_RETRY_MS;
  return isRepeat ? null : command;
}

function wantedCommand(
  mode: DestinationMode,
  switchPreview: string | null,
  status: ModeAppState,
  now: number,
): ProbeCommand | null {
  const liveId = connectionDestination(status.connection);
  const isProbed = (id: string) =>
    status.probes.some((p) => p.destination === id);

  const target = probeTarget(mode, switchPreview, liveId, now);
  if (target !== null) {
    return isProbed(target) ? null : { type: "probe", id: target };
  }
  // a confirmed switch moves `active` before the status does; its probe becomes the connection's
  const isLeftover = (id: string) => id !== liveId && id !== mode.active;
  const isLive = mode.mode.mode === "live";
  const hasLeftover = status.probes.some((p) => isLeftover(p.destination));
  return isLive && hasLeftover ? { type: "unprobe" } : null;
}

function probeTarget(
  mode: DestinationMode,
  switchPreview: string | null,
  liveId: string | null,
  now: number,
): string | null {
  const isPreviewing = switchPreview !== null && switchPreview !== liveId;
  if (isPreviewing) return switchPreview;
  if (mode.mode.mode === "live") return null;
  return effectiveActive(mode, now);
}

function isSameCommand(a: ProbeCommand, b: ProbeCommand): boolean {
  if (a.type === "unprobe" || b.type === "unprobe") return a.type === b.type;
  return a.id === b.id;
}
