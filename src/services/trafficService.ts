import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { StatusResponseSchema } from "@src/services/vpnService.ts";
import {
  destinationCountry,
  destinationTitle,
  exitShortId,
} from "@src/utils/destinations.ts";

// ==========================================
// Zod Schemas & Inferred Types
// ==========================================

export const TrafficInterfaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  // Local addresses; the daemon needs them to infer direction. Never rendered.
  addresses: z.array(z.string()),
  is_default: z.boolean(),
});
export type TrafficInterface = z.infer<typeof TrafficInterfaceSchema>;

// Strict: an endpoint is an opaque id plus byte totals, never an address.
export const TrafficEndpointSchema = z.strictObject({
  id: z.string(),
  sent: z.number().int().nonnegative(),
  received: z.number().int().nonnegative(),
  // The address is one a HOPR node announced; says nothing about the traffic.
  hopr_peer: z.boolean(),
  // A destination seen inside the VPN tunnel rather than a next hop on the wire.
  tunnel: z.boolean(),
});
export type TrafficEndpoint = z.infer<typeof TrafficEndpointSchema>;

const BytesSchema = z.object({
  sent: z.number().int().nonnegative(),
  received: z.number().int().nonnegative(),
});

export const TrafficFrameSchema = z.object({
  window_seconds: z.number().int().positive(),
  current_second: z.number().int().nonnegative(),
  observed_seconds: z.number().int().nonnegative(),
  // Unfiltered per side, unlike `endpoints`, which only lists two-way endpoints for the globe.
  wire: BytesSchema,
  tunnel: BytesSchema,
  endpoints: z.array(TrafficEndpointSchema),
  omitted_endpoints: z.number().int().nonnegative(),
});
export type TrafficFrame = z.infer<typeof TrafficFrameSchema>;

export const CaptureStatusSchema = z.object({
  active: z.boolean(),
  interface: z.string().nullable(),
  error: z.string().nullable(),
  ended: z.string().nullable(),
});
export type CaptureStatus = z.infer<typeof CaptureStatusSchema>;

export const TrafficFrameResponseSchema = z.object({
  frame: TrafficFrameSchema,
  capture: CaptureStatusSchema,
  gap: z.boolean(),
});
export type TrafficFrameResponse = z.infer<typeof TrafficFrameResponseSchema>;

// ==========================================
// Derived Values
// ==========================================

/** Which capture side the rate figures read. */
export type RateSource = "wire" | "tunnel";

/** Bytes per second over one side of the capture window. */
export function averageRates(
  frame: TrafficFrame,
  source: RateSource,
): { sent: number; received: number } {
  if (frame.observed_seconds === 0) return { sent: 0, received: 0 };
  const side = source === "tunnel" ? frame.tunnel : frame.wire;
  return {
    sent: side.sent / frame.observed_seconds,
    received: side.received / frame.observed_seconds,
  };
}

export interface ConnectedExit {
  id: string;
  title: string;
  /** The hash the exit list shows after the name. */
  shortId: string;
  flag: string;
  country: string | null;
}

export interface ConnectionView {
  connected: boolean;
  /** Null when connected to a destination the status doesn't list. */
  exit: ConnectedExit | null;
  // Tunnel from Connect on: the wire carries relay overhead, probing and other apps' traffic.
  rateSource: RateSource;
}

const DISCONNECTED: ConnectionView = {
  connected: false,
  exit: null,
  rateSource: "wire",
};
const CONNECTING: ConnectionView = {
  connected: false,
  exit: null,
  rateSource: "tunnel",
};

/** Reads a `status` event payload; anything but a parsable Connected answer means disconnected. */
export function readConnection(payload: unknown): ConnectionView {
  const answer = z.object({ Ok: z.unknown() }).safeParse(payload);
  if (!answer.success) return DISCONNECTED;
  const status = StatusResponseSchema.safeParse(answer.data.Ok);
  if (!status.success) return DISCONNECTED;
  const connection = status.data.connection;
  if (connection.type === "disconnected") return DISCONNECTED;
  if (connection.type !== "connected") return CONNECTING;
  const exitId = connection.destination;
  const exit = status.data.destinations.find((entry) =>
    entry.destination.id === exitId
  );
  if (!exit) return { connected: true, exit: null, rateSource: "tunnel" };
  return {
    connected: true,
    rateSource: "tunnel",
    exit: {
      id: exit.destination.id,
      title: destinationTitle(exit.destination),
      shortId: exitShortId(exit.destination),
      flag: exit.destination.geo?.country ?? "",
      country: destinationCountry(exit.destination),
    },
  };
}

// ==========================================
// API Client
// ==========================================

export async function listTrafficInterfaces(): Promise<TrafficInterface[]> {
  const rawRes = await invoke("traffic_interfaces");
  return z.array(TrafficInterfaceSchema).parse(rawRes);
}

export async function startTrafficCapture(
  interfaceId: string,
): Promise<CaptureStatus> {
  const rawRes = await invoke("traffic_start", { interfaceId });
  return CaptureStatusSchema.parse(rawRes);
}

export async function fetchTrafficFrame(): Promise<TrafficFrameResponse> {
  const rawRes = await invoke("traffic_frame");
  return TrafficFrameResponseSchema.parse(rawRes);
}

export async function stopTrafficCapture(): Promise<void> {
  await invoke("traffic_stop");
}

export async function fetchConnection(): Promise<ConnectionView> {
  const cached = await invoke<{ status: unknown }>("get_cached_state");
  return readConnection(cached.status);
}
