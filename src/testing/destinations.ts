import type {
  Destination,
  ExitQuality,
  ProbeView,
  QualityInput,
  QuickProbeCheck,
  QuickProbeState,
  RouteHealthView,
  Slots,
} from "@src/services/vpnService.ts";

type DestinationOverrides =
  & Partial<Omit<Destination, "meta" | "overrides" | "names">>
  & {
    meta?: Partial<Destination["meta"]>;
    overrides?: Partial<Destination["overrides"]>;
    names?: Partial<Destination["names"]>;
  };

/** A configured, 1-hop destination with sensible defaults; override only what a test is about. Names are what the backend would send, never derived here. */
export function makeDestination(
  overrides: DestinationOverrides = {},
): Destination {
  const id = overrides.id ?? "dest-1";
  return {
    id,
    address: "0xexit",
    hops: 1,
    gnosis_vpn_server: "172.30.0.1:8000",
    wireguard_server: "172.30.0.1:51820",
    source: "configured",
    geo: null,
    ...overrides,
    meta: {
      name: null,
      description: null,
      other: {},
      ...overrides.meta,
    },
    overrides: {
      configured_meta: {},
      configured_gnosis_vpn_server: null,
      configured_wireguard_server: null,
      ...overrides.overrides,
    },
    names: {
      display_name: id,
      title: id,
      short_id: "xexit",
      country: null,
      description: null,
      ...overrides.names,
    },
  };
}

function measuredInput(
  kind: QualityInput["kind"],
  weight: number,
  value: number,
  points: number,
): QualityInput {
  return {
    kind,
    weight,
    value,
    points,
    measured_points: points,
    measured_at: null,
  };
}

/** Unmeasured: the score counts the input's missing value. */
function missingInput(
  kind: QualityInput["kind"],
  weight: number,
): QualityInput {
  return {
    kind,
    weight,
    value: null,
    points: 50,
    measured_points: null,
    measured_at: null,
  };
}

/** The daemon's score; `checked` says whether a probe or quick probe measured the exit's round trip. */
export function qualityFixture(score = 80, checked = false): ExitQuality {
  return {
    score,
    confidence: checked ? 60 : 36,
    inputs: [
      measuredInput("path_value", 36, 0.5, score),
      checked
        ? measuredInput("status_rtt_ms", 24, 180, score)
        : missingInput("status_rtt_ms", 24),
      missingInput("last_session_mib_per_sec", 40),
      missingInput("free_slots_share", 0),
    ],
  };
}

/** Routable and scored by the daemon. */
export function scoredRouteHealth(
  score = 80,
  checked = false,
): RouteHealthView {
  return {
    state: { type: "routable" },
    last_error: null,
    walked_at: 0,
    quality: qualityFixture(score, checked),
    quick_probe: null,
    quick_probing_since: null,
  };
}

/** Routable, scored, not checked yet. */
export function eligibleRouteHealth(): RouteHealthView {
  return scoredRouteHealth();
}

/** A phase that carries no score: a gate, or a kept failed check. */
export function unscoredRouteHealth(
  state: RouteHealthView["state"],
  walkedAt: number | null = 0,
): RouteHealthView {
  return {
    state,
    last_error: null,
    walked_at: walkedAt,
    quality: null,
    quick_probe: null,
    quick_probing_since: null,
  };
}

/** The walk found nothing plannable. */
export function noPathRouteHealth(): RouteHealthView {
  return unscoredRouteHealth({ type: "no_route" });
}

/** The service refuses a connect: only a config change helps. */
export function notAllowedRouteHealth(): RouteHealthView {
  return unscoredRouteHealth({ type: "not_allowed" }, null);
}

/** What one quick probe measured: slots plus a round trip in ms. */
export function quickProbeCheck(
  slots: Slots,
  rtt = 100,
  checkedAt = 0,
): QuickProbeCheck {
  return {
    checked_at: checkedAt,
    versions: { api: ["v1"], server: null },
    api_version: "v1",
    load: { slots, load_avg: { one: 0.5, five: 0.5, fifteen: 0.5, nproc: 4 } },
    status_rtt: rtt,
  };
}

/** A quick probe that measured the exit: slots plus a round trip in ms. */
export function checkedQuickProbe(
  slots: Slots,
  rtt = 100,
  checkedAt = 0,
): QuickProbeState {
  return { type: "checked", ...quickProbeCheck(slots, rtt, checkedAt) };
}

/** The daemon's probe session on `id`, already reporting slots and a round trip. */
export function probeViewFor(
  id: string,
  slots: Slots,
  rtt = 100,
  checkedAt = 0,
): ProbeView {
  return {
    destination: id,
    state: "ready",
    session_since: 0,
    versions: { api: ["v1"], server: null },
    api_version: "v1",
    ping_rtt: rtt,
    load: { slots, load_avg: { one: 0.5, five: 0.5, fifteen: 0.5, nproc: 4 } },
    checked_at: checkedAt,
    consecutive_failures: 0,
    last_error: null,
  };
}
