import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";

// ==========================================
// Zod Schemas & Inferred Types
// ==========================================

// Unit variants arrive as {"type": "x"}; the app only ever needs the tag.
function unitVariant<const T extends readonly [string, ...string[]]>(
  values: T,
) {
  return z.object({ type: z.enum(values) }).transform((v) => v.type);
}

// In attempt order; ConnectStage reads the order as progress. Paying splits by its payment.
export const CONNECT_STEPS = [
  "checking_exit",
  "securing",
  "opening_tunnel",
  "paying_requested",
  "paying_sent",
  "verifying",
] as const;
export type ConnectStep = (typeof CONNECT_STEPS)[number];

export const ConnectStepSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("checking_exit") }),
    z.object({ type: z.literal("securing") }),
    z.object({ type: z.literal("opening_tunnel") }),
    z.object({
      type: z.literal("paying"),
      payment: unitVariant(["requested", "sent"]),
    }),
    z.object({ type: z.literal("verifying") }),
  ])
  .transform((v): ConnectStep =>
    v.type === "paying" ? `paying_${v.payment}` : v.type
  );

export const ConnectIssueKindSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("exit_unreachable") }),
  z.object({ type: z.literal("peers_unavailable") }),
  z.object({ type: z.literal("payment_route_unavailable") }),
  z.object({
    type: z.literal("registration_failed"),
    reason: unitVariant([
      "timeout",
      "connection_reset",
      "local_listener_unreachable",
      "not_found",
      "request",
      "invalid_url",
    ]),
  }),
  z.object({ type: z.literal("payment_failed") }),
  z.object({ type: z.literal("insufficient_funds") }),
  z.object({ type: z.literal("tunnel_unverified") }),
  z.object({
    type: z.literal("internal"),
    reason: unitVariant([
      "runtime",
      "surb_config",
      "routing",
      "wire_guard",
      "remote_data",
    ]),
  }),
]);

export const ConnectIssueSchema = z.object({
  kind: ConnectIssueKindSchema,
  // In a row, across the daemon's retries of this connect.
  attempts: z.number(),
  // Raw root cause for the log; captions key on kind, which is what the user can act on.
  message: z.string(),
});
export type ConnectIssue = z.infer<typeof ConnectIssueSchema>;

export const DisconnectPhaseSchema = unitVariant([
  "disconnecting",
  "opening_bridge",
  "unregister_wg",
  "closing_bridge",
]);
export type DisconnectPhase = z.infer<typeof DisconnectPhaseSchema>;

export const TunnelStallSchema = z.object({
  since: z.number(),
  failed_pings: z.number(),
  // The daemon reconnects once failed_pings reaches this.
  reconnect_at: z.number(),
});
export type TunnelStall = z.infer<typeof TunnelStallSchema>;

// Wei arrives as a decimal string since JSON numbers stop at 2^53; bigint at the boundary rejects malformed values early.
const BigIntStringSchema = z.string().transform((s) => BigInt(s));

// "free" until the exit asks for a chunk: traffic runs on its allowance until then.
export const PixPhaseSchema = unitVariant([
  "free",
  "payment_pending",
  "payment_failed",
  "funded",
]);
export type PixPhase = z.infer<typeof PixPhaseSchema>;

// The live session's chunks; byte counts stay far below 2^53.
export const PixChunkStatsSchema = z.object({
  phase: PixPhaseSchema,
  chunk_bytes: z.number(),
  bytes_bought: z.number(),
  bytes_left: z.number().nullable(),
});
export type PixChunkStats = z.infer<typeof PixChunkStatsSchema>;

export const ConnectionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("disconnected") }),
  z.object({
    type: z.literal("connecting"),
    destination: z.string(),
    since: z.number(),
    step: ConnectStepSchema,
    // null while the attempt progresses.
    issue: ConnectIssueSchema.nullable(),
    // null until the session opens.
    pix: PixChunkStatsSchema.nullable(),
  }),
  z.object({
    type: z.literal("reconnecting"),
    destination: z.string(),
    since: z.number(),
    // null while the daemon waits on route health before the next attempt.
    step: ConnectStepSchema.nullable(),
    issue: ConnectIssueSchema.nullable(),
  }),
  z.object({
    type: z.literal("connected"),
    destination: z.string(),
    since: z.number(),
    // Latest ICMP round trip through the tunnel, in ms.
    tunnel_ping_rtt: z.number().nullable(),
    stall: TunnelStallSchema.nullable(),
    pix: PixChunkStatsSchema.nullable(),
  }),
]);
export type Connection = z.infer<typeof ConnectionSchema>;

export const DisconnectingSchema = z.object({
  destination: z.string(),
  since: z.number(),
  phase: DisconnectPhaseSchema,
});
export type Disconnecting = z.infer<typeof DisconnectingSchema>;

// .catch(undefined): garbage from the server must never reach the CSS class string in Flag.tsx.
const FlagCodeSchema = z
  .string()
  .regex(/^[a-zA-Z]{2}$/)
  .transform((s) => s.toLowerCase())
  .optional()
  .catch(undefined);

// Operator-published labels: the keys the client recognizes, plus everything else it kept.
const MetaSchema = z.object({
  name: z.string().nullable(),
  description: z.string().nullable(),
  other: z.record(z.string(), z.string()),
});

// Derived by the client from the exit's announced address; source is informational, so any value parses.
const GeoSchema = z.object({
  country: FlagCodeSchema,
  source: z.object({ type: z.string() }),
});

export const DestinationSourceSchema = unitVariant([
  "configured",
  "discovered",
  "configured_and_discovered",
]);
export type DestinationSource = z.infer<typeof DestinationSourceSchema>;

// What configuration pinned for this destination; every key present is a pin.
const OverridesSchema = z.object({
  configured_meta: z.record(z.string(), z.string()),
  configured_gnosis_vpn_server: z.string().nullable(),
  configured_wireguard_server: z.string().nullable(),
});

export const DestinationSchema = z.object({
  id: z.string(),
  meta: MetaSchema,
  geo: GeoSchema.nullable().optional(),
  address: z.string(),
  hops: z.number(),
  gnosis_vpn_server: z.string(),
  wireguard_server: z.string(),
  source: DestinationSourceSchema,
  // The daemon always sends this; defaulted so a missing one degrades to "nothing pinned".
  overrides: OverridesSchema.default({
    configured_meta: {},
    configured_gnosis_vpn_server: null,
    configured_wireguard_server: null,
  }),
});

// Named by the backend alone (src-tauri/src/exit_label.rs), so the main window and the tray agree.
const ExitNamesSchema = z.object({
  display_name: z.string(),
  title: z.string(),
  short_id: z.string(),
  country: z.string().nullable(),
  description: z.string().nullable(),
});
export type ExitNames = z.infer<typeof ExitNamesSchema>;

/** A destination as the status lists it, with its names attached. */
export type Destination = z.infer<typeof DestinationSchema> & {
  names: ExitNames;
};

export const SlotsSchema = z.object({
  total: z.number(),
  available: z.number(),
  connected: z.number(),
});
export type Slots = z.infer<typeof SlotsSchema>;

export const LoadAvgSchema = z.object({
  one: z.number(),
  five: z.number(),
  fifteen: z.number(),
  nproc: z.number(),
});
export type LoadAvg = z.infer<typeof LoadAvgSchema>;

export const HealthSchema = z.object({
  slots: SlotsSchema,
  load_avg: LoadAvgSchema,
});
export type Health = z.infer<typeof HealthSchema>;

// What an exit publishes about itself; server is absent on exits that predate publishing it.
export const ExitVersionsSchema = z.object({
  api: z.array(z.string()),
  server: z.string().nullable(),
});
export type ExitVersions = z.infer<typeof ExitVersionsSchema>;

// Where an exit stands on the way to a connect; each phase passed every one above it.
export const RouteHealthStateSchema = z.discriminatedUnion("type", [
  // 0-hop or 2+ hops without the service flag that allows them
  z.object({ type: z.literal("not_allowed") }),
  z.object({ type: z.literal("no_route") }),
  // a path, but no probe session on the exit
  z.object({ type: z.literal("routable") }),
  z.object({ type: z.literal("probing") }),
  z.object({ type: z.literal("check_failed"), error: z.string() }),
  z.object({ type: z.literal("incompatible"), offered: z.array(z.string()) }),
  z.object({ type: z.literal("full") }),
  z.object({ type: z.literal("ready") }),
]);
export type RouteHealthState = z.infer<typeof RouteHealthStateSchema>;

// What one quick probe measured; api_version null means no version we support.
export const QuickProbeCheckSchema = z.object({
  checked_at: z.number(),
  versions: ExitVersionsSchema,
  api_version: z.string().nullable(),
  load: HealthSchema,
  status_rtt: z.number(),
});
export type QuickProbeCheck = z.infer<typeof QuickProbeCheckSchema>;

// The last one-shot exit check; it stays while a re-check runs.
export const QuickProbeStateSchema = z.discriminatedUnion("type", [
  QuickProbeCheckSchema.extend({ type: z.literal("checked") }),
  z.object({
    type: z.literal("failed"),
    checked_at: z.number(),
    error: z.string(),
  }),
]);
export type QuickProbeState = z.infer<typeof QuickProbeStateSchema>;

// Named like the daemon's `[exit_quality]` config keys.
export const QualityInputKindSchema = unitVariant([
  "path_value",
  "status_rtt_ms",
  "last_session_mib_per_sec",
  "free_slots_share",
  "load_per_core",
  "exit_channels",
]);
export type QualityInputKind = z.infer<typeof QualityInputKindSchema>;

// weight 0 is logged only; value null means the score used the input's missing value
export const QualityInputSchema = z.object({
  kind: QualityInputKindSchema,
  weight: z.number(),
  value: z.number().nullable(),
  // what counted toward the score; measured_points is the curve value before an old last session fades
  points: z.number(),
  measured_points: z.number().nullable(),
  measured_at: z.number().nullable(),
});
export type QualityInput = z.infer<typeof QualityInputSchema>;

// 0–100 on an absolute scale; confidence is the share of weight that was measured.
export const ExitQualitySchema = z.object({
  score: z.number(),
  confidence: z.number(),
  inputs: z.array(QualityInputSchema),
});
export type ExitQuality = z.infer<typeof ExitQualitySchema>;

export const RouteHealthViewSchema = z.object({
  state: RouteHealthStateSchema,
  last_error: z.string().nullable(),
  // null before the first graph walk
  walked_at: z.number().nullable(),
  // present exactly while the state can still lead to a connect
  quality: ExitQualitySchema.nullable(),
  quick_probe: QuickProbeStateSchema.nullable(),
  quick_probing_since: z.number().nullable(),
});
export type RouteHealthView = z.infer<typeof RouteHealthViewSchema>;

export const ProbeStateSchema = unitVariant([
  "opening",
  "checking",
  "ready",
  "reopening",
]);
export type ProbeState = z.infer<typeof ProbeStateSchema>;

// A long-lived probe session and the latest result of each of its checks.
export const ProbeViewSchema = z.object({
  destination: z.string(),
  state: ProbeStateSchema,
  session_since: z.number().nullable(),
  versions: ExitVersionsSchema.nullable(),
  api_version: z.string().nullable(),
  ping_rtt: z.number().nullable(),
  load: HealthSchema.nullable(),
  checked_at: z.number().nullable(),
  consecutive_failures: z.number(),
  last_error: z.string().nullable(),
});
export type ProbeView = z.infer<typeof ProbeViewSchema>;

const DestinationStateSchema = z.object({
  destination: DestinationSchema,
  route_health: RouteHealthViewSchema.nullable(),
});
export type DestinationState =
  & Omit<z.infer<typeof DestinationStateSchema>, "destination">
  & { destination: Destination };

export const ConnectResponseSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("already_connected"),
    destination: DestinationSchema,
  }),
  z.object({ type: z.literal("connecting"), destination: DestinationSchema }),
  // Accepted; the service probes the exit until it is ready, then connects.
  z.object({
    type: z.literal("waiting_to_connect"),
    destination: DestinationSchema,
    route_health: RouteHealthStateSchema,
  }),
  // Only `not_allowed` or `incompatible`: a config change or an exit upgrade helps.
  z.object({
    type: z.literal("unable_to_connect"),
    destination: DestinationSchema,
    route_health: RouteHealthStateSchema,
  }),
  z.object({ type: z.literal("destination_not_found") }),
  // One exit reachable by several paths; the user has to pick one of the candidate ids.
  z.object({
    type: z.literal("destination_ambiguous"),
    candidates: z.array(z.string()),
  }),
  z.object({
    type: z.literal("other_vpn_active"),
    interfaces: z.array(z.string()),
  }),
  // Root could not apply the block, so the connect was not accepted.
  z.object({ type: z.literal("killswitch_failed"), reason: z.string() }),
]);
export type ConnectResponse = z.infer<typeof ConnectResponseSchema>;

// Normal runs configured and discovered exits; bootstrap only the service's fixed node set.
export const ModeSchema = unitVariant(["normal", "bootstrap"]);
export type Mode = z.infer<typeof ModeSchema>;

export const SetModeResponseSchema = unitVariant([
  // The worker restarts in the new mode; a connection it had is gone.
  "switching",
  "unchanged",
  // The service's configuration has no bootstrap node set.
  "unavailable",
]);
export type SetModeResponse = z.infer<typeof SetModeResponseSchema>;

// Why the worker cannot run; a respawn would fail the same way. Exit codes are for logs only.
export const WorkerFailureSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("data_unavailable") }),
  z.object({ type: z.literal("identity_rejected") }),
  z.object({ type: z.literal("invalid_config"), exit_code: z.number() }),
  z.object({ type: z.literal("start_failed") }),
]);
export type WorkerFailure = z.infer<typeof WorkerFailureSchema>;

export const BlockReasonSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("lockdown") }),
  // A connect is still in force while no worker serves it yet.
  z.object({ type: z.literal("reconnecting") }),
  // Only Disconnect or a new start helps; the service does not retry.
  z.object({ type: z.literal("worker_failed"), cause: WorkerFailureSchema }),
  // Only Disconnect lifts the block and rewrites the state.
  z.object({ type: z.literal("state_unreadable") }),
]);
export type BlockReason = z.infer<typeof BlockReasonSchema>;

// The firewall policy the service holds; blocked lets nothing but the service itself out.
export const KillswitchPolicySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("off") }),
  z.object({ type: z.literal("blocked"), reason: BlockReasonSchema }),
  z.object({ type: z.literal("connecting") }),
  z.object({ type: z.literal("connected") }),
]);
export type KillswitchPolicy = z.infer<typeof KillswitchPolicySchema>;

export const KillswitchSettingsSchema = z.object({
  // Blocked instead of off while disconnected.
  lockdown: z.boolean(),
  // No LAN access outside the tunnel.
  lan_lockdown: z.boolean(),
});
export type KillswitchSettings = z.infer<typeof KillswitchSettingsSchema>;

export const SetKillswitchResponseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("applied"), settings: KillswitchSettingsSchema }),
  // Root cannot trust its saved state; only Disconnect rewrites it.
  z.object({ type: z.literal("state_unreadable") }),
]);
export type SetKillswitchResponse = z.infer<typeof SetKillswitchResponseSchema>;

export const KillswitchStatusSchema = z.object({
  policy: KillswitchPolicySchema,
  settings: KillswitchSettingsSchema,
});
export type KillswitchStatus = z.infer<typeof KillswitchStatusSchema>;

export const DisconnectResponseSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("disconnecting"),
    destination: DestinationSchema,
  }),
  z.object({ type: z.literal("not_connected") }),
]);
export type DisconnectResponse = z.infer<typeof DisconnectResponseSchema>;

export const ProbeResponseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("probing"), destination: DestinationSchema }),
  // Only one user probe exists; this one took the place of `previous`.
  z.object({
    type: z.literal("replaced"),
    destination: DestinationSchema,
    previous: DestinationSchema,
  }),
  z.object({
    type: z.literal("already_probing"),
    destination: DestinationSchema,
  }),
  z.object({
    type: z.literal("unable_to_probe"),
    destination: DestinationSchema,
    route_health: RouteHealthStateSchema,
  }),
  z.object({ type: z.literal("not_ready") }),
  z.object({ type: z.literal("destination_not_found") }),
  z.object({
    type: z.literal("destination_ambiguous"),
    candidates: z.array(z.string()),
  }),
]);
export type ProbeResponse = z.infer<typeof ProbeResponseSchema>;

export const UnprobeResponseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("closing"), destination: DestinationSchema }),
  // A connection attempt is registering over the session right now.
  z.object({ type: z.literal("in_use"), destination: DestinationSchema }),
  z.object({ type: z.literal("not_probing") }),
]);
export type UnprobeResponse = z.infer<typeof UnprobeResponseSchema>;

// Accepted checks run in the background; their result shows up under the destination's route health.
export const QuickProbeResponseSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("checking"), destination: DestinationSchema }),
  z.object({
    type: z.literal("unable_to_probe"),
    destination: DestinationSchema,
    route_health: RouteHealthStateSchema,
  }),
  z.object({
    type: z.literal("already_probing"),
    destination: DestinationSchema,
  }),
  z.object({
    type: z.literal("already_checking"),
    destination: DestinationSchema,
  }),
  z.object({ type: z.literal("not_ready") }),
  z.object({ type: z.literal("destination_not_found") }),
  z.object({
    type: z.literal("destination_ambiguous"),
    candidates: z.array(z.string()),
  }),
]);
export type QuickProbeResponse = z.infer<typeof QuickProbeResponseSchema>;

export const FundingLevelSchema = unitVariant(["good", "low", "empty"]);
export type FundingLevel = z.infer<typeof FundingLevelSchema>;

// Traffic/gas health, already pooled by the daemon, plus how much more is needed.
export const FundingStatusSchema = z.object({
  traffic: FundingLevelSchema,
  gas: FundingLevelSchema,
  // wxHOPR up to 30 GiB of available data at the PIX price; null while traffic is good.
  wxhopr_deficit: BigIntStringSchema.nullable(),
  xdai_deficit: BigIntStringSchema.nullable(),
  // wxHOPR the Safe lacks for the next channel top-up pass; informational, never moves traffic.
  refill_shortfall: BigIntStringSchema.nullable(),
});
export type FundingStatus = z.infer<typeof FundingStatusSchema>;

export const BalanceRecommendationSchema = z.object({
  wxhopr: BigIntStringSchema,
  xdai: BigIntStringSchema,
  channel_stakes: BigIntStringSchema,
  // PIX pool shielded from the Safe once; part of `wxhopr`, only during onboarding.
  pix_pool: BigIntStringSchema,
  fee_to_start: BigIntStringSchema,
  txs_to_start: z.number(),
  xdai_fee_per_tx: BigIntStringSchema,
  // What the next top-up pass will try to spend; not part of `wxhopr`.
  topup_headroom: BigIntStringSchema,
  // One PIX pool top-up and every target channel's opening stake, which buy no data; zero when unknown.
  kept_from_data: z.string().default("0").transform((s) => BigInt(s)),
});
export type BalanceRecommendation = z.infer<typeof BalanceRecommendationSchema>;

export const CapacitySchema = z.object({
  stake: BigIntStringSchema,
  expected_messages: z.number(),
  min_guaranteed_messages: z.number(),
  byte_capacity: z.number(),
});
export type Capacity = z.infer<typeof CapacitySchema>;

// The funds paying for exit traffic (the PIX pool): byte_capacity values them at the relay rate, bytes_from_exits is what they buy from exits, total_bytes_at_pix_price is all wxHOPR beyond kept_from_data at the PIX price.
export const ExitTrafficFundsSchema = z.object({
  stake: BigIntStringSchema,
  byte_capacity: z.number(),
  bytes_from_exits: z.number(),
  total_bytes_at_pix_price: z.number(),
  // One PIX pool top-up and every target channel's opening stake; absent from daemons that count all wxHOPR as data.
  kept_from_data: z.string().default("0").transform((s) => BigInt(s)),
  // Wei per byte; zero without a PIX pool.
  price_per_byte: BigIntStringSchema,
});
export type ExitTrafficFunds = z.infer<typeof ExitTrafficFundsSchema>;

// The funds paying for relays — open outgoing channels keyed by checksum address, wxHOPR on the node EOA (not yet swept into the Safe), the unallocated Safe balance — and for exit traffic.
export const CapacityAllocationsSchema = z.object({
  peer_allocations: z.record(z.string(), CapacitySchema),
  node: CapacitySchema,
  safe: CapacitySchema,
  exit_traffic: ExitTrafficFundsSchema,
});
export type CapacityAllocations = z.infer<typeof CapacityAllocationsSchema>;

export const WarmupStageSchema = unitVariant([
  "initializing",
  "validating_config",
  "identifying_node",
  "connecting_blockchain",
  "creating_node",
  "starting_node",
  "ready",
  "uninitialized",
  "waiting_for_funds",
  "checking_balance",
  "validating_network_config",
  "checking_onchain_address",
  "registering_safe",
  "announcing_node",
  "awaiting_key_binding",
  "initializing_services",
  "running",
  "terminated",
  "degraded",
  "failed",
]);
export type WarmupStage = z.infer<typeof WarmupStageSchema>;

export const HoprStatusSchema = unitVariant([
  "uninitialized",
  "waiting_for_funds",
  "checking_balance",
  "validating_network_config",
  "checking_onchain_address",
  "registering_safe",
  "announcing_node",
  "awaiting_key_binding",
  "initializing_services",
  "running",
  "terminated",
  "degraded",
  "failed",
]);
export type HoprStatus = z.infer<typeof HoprStatusSchema>;

// Unavailable after three failed maintenance samples in a row; `since` is ms since epoch.
export const ChannelMaintenanceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ok") }),
  z.object({ type: z.literal("unavailable"), since: z.number() }),
]);
export type ChannelMaintenance = z.infer<typeof ChannelMaintenanceSchema>;

export const StartupIssueKindSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("unreachable") }),
  z.object({ type: z.literal("service_unavailable") }),
  z.object({ type: z.literal("incompatible") }),
  z.object({ type: z.literal("other") }),
]);
export type StartupIssueKind = z.infer<typeof StartupIssueKindSchema>;

// A startup step keeps failing; `since` is the streak's first failure in ms since epoch.
export const StartupIssueSchema = z.object({
  kind: StartupIssueKindSchema,
  message: z.string(),
  since: z.number(),
});
export type StartupIssue = z.infer<typeof StartupIssueSchema>;

export const InitSchema = z.object({
  type: z.literal("init"),
  issue: StartupIssueSchema.nullable(),
});
export type Init = z.infer<typeof InitSchema>;

export const PreparingSafeSchema = z.object({
  type: z.literal("preparing_safe"),
  node_address: z.string(),
  node_xdai: BigIntStringSchema,
  node_wxhopr: BigIntStringSchema,
  issue: StartupIssueSchema.nullable(),
  balance_recommendation: BalanceRecommendationSchema.nullable(),
});
export type PreparingSafe = z.infer<typeof PreparingSafeSchema>;

export const DeployingSafeSchema = z.object({
  type: z.literal("deploying_safe"),
  node_address: z.string(),
});
export type DeployingSafe = z.infer<typeof DeployingSafeSchema>;

export const WarmupSchema = z.object({
  type: z.literal("warmup"),
  stage: WarmupStageSchema,
  issue: StartupIssueSchema.nullable(),
});
export type Warmup = z.infer<typeof WarmupSchema>;

export const RunningSchema = z.object({
  type: z.literal("running"),
  hopr_status: HoprStatusSchema.nullable(),
  funding_status: FundingStatusSchema.nullable(),
  channel_maintenance: ChannelMaintenanceSchema,
});
export type Running = z.infer<typeof RunningSchema>;

export const RunModeSchema = z.discriminatedUnion("type", [
  InitSchema,
  PreparingSafeSchema,
  DeployingSafeSchema,
  WarmupSchema,
  RunningSchema,
  z.object({ type: z.literal("shutdown") }),
  z.object({ type: z.literal("restarting") }),
  z.object({ type: z.literal("not_running") }),
]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const InfoSchema = z.object({
  node_address: z.string(),
  node_peer_id: z.string(),
  safe_address: z.string(),
});
export type Info = z.infer<typeof InfoSchema>;

export const StatusResponseSchema = z.object({
  run_mode: RunModeSchema,
  destinations: z.array(DestinationStateSchema),
  // Where the service is headed; set before and during every connection attempt.
  target: z.string().nullable(),
  connection: ConnectionSchema,
  // Teardowns run in the background and may overlap a new connection.
  disconnecting: z.array(DisconnectingSchema),
  // The connection's probe first, then the user probe.
  probes: z.array(ProbeViewSchema),
  // Data an exit sells per PIX chunk; null until the node runs.
  pix_chunk_bytes: z.number().nullable(),
  // The PIX price exit traffic is bought at, from the service's config; 0 from an older service.
  pix_price_per_byte: BigIntStringSchema,
  // Recently connected exits on this network, newest first.
  recent: z.array(z.string()),
  // The mode the service runs, or runs next while no worker runs.
  mode: ModeSchema,
  // Whether the service's configuration has a bootstrap node set; the setting shows only then.
  bootstrap_available: z.boolean(),
  // Another VPN's up tunnels; the service refuses a first connect while any is listed.
  other_vpns: z.array(z.string()),
  killswitch: KillswitchStatusSchema,
  exit_names: z.record(z.string(), ExitNamesSchema)
    .transform((names) => new Map(Object.entries(names))),
}).transform(({ exit_names, ...status }, ctx) => {
  const destinations: DestinationState[] = [];
  for (const state of status.destinations) {
    const names = exit_names.get(state.destination.id);
    if (names === undefined) {
      ctx.issues.push({
        code: "custom",
        message: `no names for destination ${state.destination.id}`,
        input: state.destination.id,
        path: ["exit_names"],
      });
      return z.NEVER;
    }
    destinations.push({
      ...state,
      destination: { ...state.destination, names },
    });
  }
  return { ...status, destinations };
});
export type StatusResponse = z.infer<typeof StatusResponseSchema>;

export const BalanceResponseSchema = z.object({
  node: BigIntStringSchema,
  safe: BigIntStringSchema,
  channels_out: BigIntStringSchema,
  info: InfoSchema,
  funding_status: FundingStatusSchema.nullable(),
  ideal_balance: BalanceRecommendationSchema.nullable(),
  capacity_allocations: CapacityAllocationsSchema.nullable(),
});
export type BalanceResponse = z.infer<typeof BalanceResponseSchema>;

export const ServiceInfoSchema = z.object({
  version: z.string(),
  package_version: z.string().nullable(),
  log_file: z.string().nullable(),
  // Null for a non-owner: the daemon keeps another user's home path to itself.
  worker_log_dir: z.string().nullable(),
});
export type ServiceInfo = z.infer<typeof ServiceInfoSchema>;

/** Status `Err` payload for a missing daemon socket; mirrors SERVICE_NOT_RUNNING_ERROR in commands.rs. */
export const SERVICE_NOT_RUNNING_ERROR = "service_not_running";
/** Status `Err` payload while another local user owns the worker; mirrors IN_USE_BY_OTHER_USER_ERROR in commands.rs. */
export const IN_USE_BY_OTHER_USER_ERROR = "in_use_by_other_user";
/** Command `Err` payload; mirrors STATE_NOT_SAVED_ERROR in commands.rs. */
export const STATE_NOT_SAVED_ERROR = "state_not_saved";

/** Root applied the change but could not save it; it retries the write itself. */
export class StateNotSavedError extends Error {}

export const ServiceNotRunningInfoSchema = z.object({
  platform: z.string(),
  migrate_log_paths: z.array(z.string()),
  start_command: z.string(),
  migration_pending: z.boolean(),
  migrate_commands: z.object({
    has_own_identity: z.boolean(),
    identity: z.string(),
    start_clean: z.string(),
  }).nullable(),
  switch_pending: z.boolean(),
  switch_from: z.array(z.string()),
  switch_commands: z.array(z.string()),
  upload_log_command: z.string(),
  can_start_from_app: z.boolean(),
});
export type ServiceNotRunningInfo = z.infer<typeof ServiceNotRunningInfoSchema>;

// ==========================================
// Helper Functions
// ==========================================

export function formatWarmupStatus(stage: WarmupStage): string {
  switch (stage) {
    case "initializing":
      return "Initializing edge client";
    case "validating_config":
      return "Validating edge client configuration";
    case "identifying_node":
      return "Identifying ourselves";
    case "connecting_blockchain":
      return "Querying ledger";
    case "creating_node":
      return "Creating edge client runtime";
    case "starting_node":
      return "Starting edge client runtime";
    case "ready":
      return "Edge client runtime ready for action";
    case "uninitialized":
      return "Orienting ourselves";
    case "waiting_for_funds":
      return "Waiting to get funded";
    case "checking_balance":
      return "Checking funding state";
    case "validating_network_config":
      return "Validating network configuration";
    case "checking_onchain_address":
      return "Checking onchain address";
    case "registering_safe":
      return "Registering safe identity";
    case "announcing_node":
      return "Announcing ourselves";
    case "awaiting_key_binding":
      return "Waiting for ledger verification";
    case "initializing_services":
      return "Initializing service layers";
    case "running":
      return "Running";
    case "terminated":
      return "Terminated";
    case "degraded":
      return "Degraded";
    case "failed":
      return "Failed";
  }
}

/** Init precedes the edge client and reads as its first warmup stage. */
export function warmupProgress(
  rm: RunMode | null | undefined,
): { stage: WarmupStage; issue: StartupIssue | null } | null {
  if (rm?.type === "init") {
    return { stage: "initializing", issue: rm.issue };
  }
  if (rm?.type === "warmup") {
    return { stage: rm.stage, issue: rm.issue };
  }
  return null;
}

export function isPreparingSafeRunMode(
  rm: RunMode | null | undefined,
): rm is PreparingSafe {
  return rm?.type === "preparing_safe";
}

export function isDeployingSafeRunMode(
  rm: RunMode | null | undefined,
): rm is DeployingSafe {
  return rm?.type === "deploying_safe";
}

export function isRunningRunMode(
  rm: RunMode | null | undefined,
): rm is Running {
  return rm?.type === "running";
}

/** The exit a connection is up, coming up or coming back on. */
export function connectionDestination(connection: Connection): string | null {
  return connection.type === "disconnected" ? null : connection.destination;
}

/** The live session's PIX chunks; a reconnect has no session to report. */
export function connectionPix(connection: Connection): PixChunkStats | null {
  const hasSession = connection.type === "connected" ||
    connection.type === "connecting";
  return hasSession ? connection.pix : null;
}

// ==========================================
// API Client Service
// ==========================================

export class VPNService {
  // Schema mismatches are frontend-only knowledge; persist them before rethrowing.
  private static logZodIssues(context: string, error: z.ZodError): void {
    const issues = error.issues
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    VPNService.logToFile("error", `${context} schema mismatch: ${issues}`);
  }

  static async connect(id: string): Promise<ConnectResponse> {
    let rawRes;
    try {
      rawRes = await invoke("connect", { id });
      return ConnectResponseSchema.parse(rawRes);
    } catch (error) {
      // callers log the rethrown message; only the schema detail is added here
      if (error instanceof z.ZodError) {
        console.error("Issues with ConnectResponseSchema", rawRes);
        VPNService.logZodIssues("connect response", error);
      }
      if (error === STATE_NOT_SAVED_ERROR) throw new StateNotSavedError(error);
      throw new Error(`Connect error: ${error}`);
    }
  }

  /** Switches the service's mode; a switch ends any connection. */
  static async setMode(bootstrap: boolean): Promise<SetModeResponse> {
    let rawRes;
    try {
      rawRes = await invoke("set_mode", { bootstrap });
      return SetModeResponseSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with SetModeResponseSchema", rawRes);
        VPNService.logZodIssues("set mode response", error);
      }
      if (error === STATE_NOT_SAVED_ERROR) throw new StateNotSavedError(error);
      throw new Error(`Set mode error: ${error}`);
    }
  }

  /** Changes only the settings given; resolves to all of them as the service now holds them, or its refusal. */
  static async setKillswitch(
    change: Partial<KillswitchSettings>,
  ): Promise<SetKillswitchResponse> {
    let rawRes;
    try {
      rawRes = await invoke("set_killswitch", {
        lockdown: change.lockdown ?? null,
        lanLockdown: change.lan_lockdown ?? null,
      });
      return SetKillswitchResponseSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with SetKillswitchResponseSchema", rawRes);
        VPNService.logZodIssues("set killswitch response", error);
      }
      if (error === STATE_NOT_SAVED_ERROR) throw new StateNotSavedError(error);
      throw new Error(`Set killswitch error: ${error}`);
    }
  }

  static async disconnect(): Promise<DisconnectResponse> {
    let rawRes;
    try {
      rawRes = await invoke("disconnect");
      return DisconnectResponseSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with DisconnectResponseSchema", rawRes);
        VPNService.logZodIssues("disconnect response", error);
      }
      if (error === STATE_NOT_SAVED_ERROR) throw new StateNotSavedError(error);
      throw new Error(`Disconnect error: ${error}`);
    }
  }

  /** Points the daemon's user probe session at `id`; the result streams in through status. */
  static async probe(id: string): Promise<ProbeResponse> {
    let rawRes;
    try {
      rawRes = await invoke("probe", { id });
      return ProbeResponseSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with ProbeResponseSchema", rawRes);
        VPNService.logZodIssues("probe response", error);
      }
      throw new Error(`Probe error: ${error}`);
    }
  }

  /** Closes the daemon's user probe; the connection's own probe stays. */
  static async unprobe(): Promise<UnprobeResponse> {
    let rawRes;
    try {
      rawRes = await invoke("unprobe");
      return UnprobeResponseSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with UnprobeResponseSchema", rawRes);
        VPNService.logZodIssues("unprobe response", error);
      }
      throw new Error(`Unprobe error: ${error}`);
    }
  }

  /** What the "service not running" screen shows: OS-specific paths, commands and whether a button can start it. */
  static async serviceNotRunningInfo(): Promise<ServiceNotRunningInfo> {
    let rawRes;
    try {
      rawRes = await invoke("get_service_not_running_info");
      return ServiceNotRunningInfoSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with ServiceNotRunningInfoSchema", rawRes);
        VPNService.logZodIssues("service not running info", error);
      }
      throw new Error(`Service info error: ${error}`);
    }
  }

  /** macOS only: `launchctl bootstrap` behind the admin password dialog; rejects with the reason, or "Cancelled". */
  static async startService(): Promise<void> {
    await invoke("start_service");
  }

  /** One-shot check of `id`; the daemon answers at once and reports the result under the destination. */
  static async quickProbe(id: string): Promise<QuickProbeResponse> {
    let rawRes;
    try {
      rawRes = await invoke("quick_probe", { id });
      return QuickProbeResponseSchema.parse(rawRes);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Issues with QuickProbeResponseSchema", rawRes);
        VPNService.logZodIssues("quick probe response", error);
      }
      throw new Error(`Quick probe error: ${error}`);
    }
  }

  /** Caps the status poll interval while the list is open; quick-probe results should not wait 2 s. */
  static async setStatusPollFast(fast: boolean): Promise<void> {
    try {
      await invoke("set_status_poll_fast", { fast });
    } catch (error) {
      throw new Error(`Set status poll error: ${error}`);
    }
  }

  // failures are logged by the backend's export_logs command
  static async exportLogs(destPath: string): Promise<string> {
    try {
      return await invoke<string>("export_logs", { destPath });
    } catch (error) {
      throw new Error(`Export Logs Error: ${error}`);
    }
  }

  static async getLogUploaderWebsiteUrl(): Promise<string> {
    try {
      const url = await invoke<unknown>("get_log_uploader_website_url");
      return z.url().parse(url);
    } catch (error) {
      throw new Error(`Log Uploader URL Error: ${error}`);
    }
  }

  // Fire-and-forget: log persistence must never break the caller.
  static logToFile(level: "info" | "warn" | "error", message: string): void {
    invoke("log_from_frontend", { level, message }).catch(() => {});
  }

  static getBestDestination(ds_states: StatusResponse["destinations"]): string {
    // when we have an actual StatusResponse, destinations can never be empty
    // Thats why we do not need to check for that case
    const sorted = Object.values(ds_states).sort((a, b) =>
      a.destination.id.localeCompare(b.destination.id)
    );
    return sorted[0].destination.id;
  }
}
