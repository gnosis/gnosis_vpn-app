import type { DestinationMode, ModeAppState } from "./destinationMode.ts";

export const HOVER_WARM_MS = 300;
export const PROBE_RETRY_MS = 5_000;

export type ProbeCommand = { type: "probe"; id: string } | { type: "unprobe" };

export function nextProbeCommand(_input: {
  mode: DestinationMode;
  warm: string | null;
  status: ModeAppState;
  last: { command: ProbeCommand; at: number } | null;
  now: number;
}): ProbeCommand | null {
  return null;
}
