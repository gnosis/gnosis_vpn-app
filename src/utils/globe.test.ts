import { describe, expect, it } from "vitest";

import {
  angleBetween,
  arcPoints,
  bowAwayFrom,
  cameraTarget,
  createStage,
  easeCamera,
  endpointGeo,
  exitGeo,
  FADE_SECONDS,
  type Geo,
  geoOf,
  type ListedEndpoint,
  MAX_SHOWN_ENDPOINTS,
  MAX_SHOWN_RELAYS,
  MIN_EXIT_ANGLE,
  projector,
  relayGeo,
  returnRelay,
  stageEndpoints,
  tunnelRelay,
  vec,
  YOU,
} from "./globe.ts";

const ids = (count: number, prefix = "") =>
  Array.from(
    { length: count },
    (_, n) => `${prefix}${n.toString(16).padStart(16, "0")}`,
  );

const listed = (
  count: number,
  kind: ListedEndpoint["kind"],
  prefix = "",
): ListedEndpoint[] =>
  ids(count, prefix).map((id, n) => ({ id, kind, rate: 1000 * (count - n) }));

const shownOf = (stage: ReturnType<typeof createStage>, kind?: string) =>
  [...stage.shown.values()].filter((shown) =>
    shown.dying === null && (kind === undefined || shown.kind === kind)
  );

describe("sphere maths", () => {
  it("round-trips between degrees and the unit sphere", () => {
    const [lat, lon] = geoOf(vec([47.4, 8.5]));
    expect(lat).toBeCloseTo(47.4, 9);
    expect(lon).toBeCloseTo(8.5, 9);
  });

  it("measures great-circle distance in degrees", () => {
    expect(angleBetween([0, 0], [0, 90])).toBeCloseTo(90, 9);
    expect(angleBetween([90, 0], [-90, 0])).toBeCloseTo(180, 9);
  });

  it("puts the camera centre straight at the viewer", () => {
    const [x, y, z] = projector([30, 40])(vec([30, 40]));
    expect(x).toBeCloseTo(0, 9);
    expect(y).toBeCloseTo(0, 9);
    expect(z).toBeCloseTo(1, 9);
  });

  it("draws arcs from one end to the other", () => {
    const points = arcPoints([10, 10], [40, 60]);
    expect(geoOf(points[0])[0]).toBeCloseTo(10, 6);
    const [lat, lon] = geoOf(points[points.length - 1]);
    expect(lat).toBeCloseTo(40, 6);
    expect(lon).toBeCloseTo(60, 6);
  });

  it("grows an arc only part of the way", () => {
    const half = arcPoints([0, 0], [0, 90], 0.5, 0);
    expect(geoOf(half[half.length - 1])[1]).toBeCloseTo(45, 6);
  });
});

describe("bowed arcs", () => {
  const dot = (a: readonly number[], b: readonly number[]) =>
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  it("keeps both ends and swings the middle to the left of travel", () => {
    const [from, to]: [Geo, Geo] = [[0, 0], [0, 60]];
    const bowed = arcPoints(from, to, 1, 0, 30, 0.3);
    expect(dot(bowed[0], vec(from))).toBeCloseTo(1, 6);
    expect(dot(bowed[30], vec(to))).toBeCloseTo(1, 6);
    // Eastward along the equator, left is north.
    expect(bowed[15][2]).toBeGreaterThan(0.2);
    expect(Math.hypot(...bowed[15])).toBeCloseTo(1, 6);
  });

  it("bows away from the other place", () => {
    const [from, to]: [Geo, Geo] = [[0, 0], [0, 60]];
    expect(bowAwayFrom(from, to, [40, 30])).toBe(-1);
    expect(bowAwayFrom(from, to, [-40, 30])).toBe(1);
  });
});

describe("placement", () => {
  it("gives an id the same spot every time", () => {
    expect(relayGeo("41d8be0c6a2f9e13")).toEqual(relayGeo("41d8be0c6a2f9e13"));
    expect(endpointGeo("9f2c4e81a07b3d56", YOU)).toEqual(
      endpointGeo("9f2c4e81a07b3d56", YOU),
    );
  });

  it("keeps every exit far enough from You to read the route", () => {
    for (const id of ids(500, "exit-")) {
      expect(angleBetween(YOU, exitGeo(id))).toBeGreaterThanOrEqual(
        MIN_EXIT_ANGLE,
      );
    }
  });

  it("keeps endpoints away from the poles", () => {
    for (const id of ids(500)) {
      const [lat] = endpointGeo(id, [60, 0]);
      expect(lat).toBeLessThanOrEqual(70);
      expect(lat).toBeGreaterThanOrEqual(-60);
    }
  });
});

describe("camera", () => {
  it("looks between You and the exit, nudged north-east", () => {
    const [lat, lon] = cameraTarget(null);
    expect(lat).toBeCloseTo(Math.min(52, YOU[0] + 12), 6);
    expect(lon).toBeCloseTo(YOU[1] + 12, 6);
  });

  it("glides the short way round the date line", () => {
    const [, lon] = easeCamera([0, 170], [0, -170], 0.25);
    expect(lon).toBeGreaterThan(170);
  });
});

describe("stageEndpoints", () => {
  it("reveals endpoints one at a time, busiest first", () => {
    const stage = createStage();
    const endpoints = listed(5, "other");
    stageEndpoints(stage, endpoints, 0, () => 0);
    expect([...stage.shown.keys()]).toEqual([endpoints[0].id]);
    stageEndpoints(stage, endpoints, 0.1, () => 0);
    expect(stage.shown.size).toBe(1);
    stageEndpoints(stage, endpoints, 0.35, () => 0);
    expect([...stage.shown.keys()]).toEqual([
      endpoints[0].id,
      endpoints[1].id,
    ]);
  });

  it("stops filling at the endpoint cap and the relay cap", () => {
    const stage = createStage();
    const endpoints = [
      ...listed(30, "other"),
      ...listed(25, "relay", "relay-"),
    ];
    for (let t = 0; t < 60; t += 0.05) {
      stageEndpoints(stage, endpoints, t, () => 0);
    }
    expect(shownOf(stage, "relay")).toHaveLength(MAX_SHOWN_RELAYS);
    expect(shownOf(stage).length - MAX_SHOWN_RELAYS).toBe(
      MAX_SHOWN_ENDPOINTS,
    );
  });

  it("swaps the quietest shown endpoint for a busier arrival once full", () => {
    const stage = createStage();
    const endpoints = listed(MAX_SHOWN_ENDPOINTS, "vpn");
    for (let t = 0; t < 30; t += 0.05) {
      stageEndpoints(stage, endpoints, t, () => 0);
    }
    const quietest = endpoints[endpoints.length - 1].id;
    const busy = { id: "busy", kind: "vpn" as const, rate: 1e9 };
    stageEndpoints(stage, [...endpoints, busy], 30, () => 0);
    expect(stage.shown.get("busy")?.dying).toBeNull();
    expect(stage.shown.get(quietest)?.dying).toBe(30);
    // Evicted while still listed, so it keeps fading instead of coming back.
    stageEndpoints(stage, [...endpoints, busy], 30.5, () => 0);
    expect(stage.shown.get(quietest)?.dying).toBe(30);
  });

  it("fades out an endpoint that left and then forgets it", () => {
    const stage = createStage();
    const [only] = listed(1, "other");
    stageEndpoints(stage, [only], 0, () => 0);
    stageEndpoints(stage, [], 1, () => 0);
    expect(stage.shown.get(only.id)?.dying).toBe(1);
    stageEndpoints(stage, [], 1 + FADE_SECONDS, () => 0);
    expect(stage.shown.has(only.id)).toBe(false);
  });

  it("keeps an endpoint that returns before its fade ends", () => {
    const stage = createStage();
    const [only] = listed(1, "other");
    stageEndpoints(stage, [only], 0, () => 0);
    stageEndpoints(stage, [], 1, () => 0);
    stageEndpoints(stage, [only], 1.5, () => 0);
    expect(stage.shown.get(only.id)?.dying).toBeNull();
    expect(stage.shown.get(only.id)?.born).toBe(0);
  });
});

describe("tunnel relays", () => {
  const exit = exitGeo("exit");
  const staged = (endpoints: ListedEndpoint[]) => {
    const stage = createStage();
    for (let t = 0; t < 30; t += 0.1) {
      stageEndpoints(stage, endpoints, t, () => 0);
    }
    return stage;
  };
  // Positive on one side of the You-to-exit line, negative on the other.
  const side = (id: string) => {
    const [a, b, p] = [vec(YOU), vec(exit), vec(relayGeo(id))];
    return Math.sign(
      (a[1] * b[2] - a[2] * b[1]) * p[0] + (a[2] * b[0] - a[0] * b[2]) * p[1] +
        (a[0] * b[1] - a[1] * b[0]) * p[2],
    );
  };
  const inView = (id: string) =>
    angleBetween(cameraTarget(exit), relayGeo(id)) < 75;
  const furthest = (relays: ListedEndpoint[]) =>
    relays.reduce((far, relay) =>
      angleBetween(YOU, relayGeo(relay.id)) >
          angleBetween(YOU, relayGeo(far.id))
        ? relay
        : far
    ).id;
  const relays = listed(12, "relay");
  const visible = relays.filter((relay) => inView(relay.id));

  it("leaves over the relay furthest from You that stays in view, never another kind", () => {
    const busyOther = { ...listed(1, "other", "b")[0], rate: 1e9 };
    expect(visible.length).toBeGreaterThan(2);
    expect(tunnelRelay(staged([...relays, busyOther]), null, exit)).toBe(
      furthest(visible),
    );
    expect(tunnelRelay(staged([busyOther]), null, exit)).toBeNull();
  });

  it("drops a relay the camera of another exit leaves behind", () => {
    const stage = staged(relays);
    const hidden = relays.find((relay) => !inView(relay.id))!;
    expect(hidden).toBeDefined();
    expect(tunnelRelay(stage, hidden.id, exit)).toBe(furthest(visible));
    const outbound = furthest(visible);
    expect(returnRelay(stage, hidden.id, outbound, exit)).not.toBe(hidden.id);
  });

  it("keeps its relay while it is shown and moves on once it leaves", () => {
    const stage = staged(relays);
    const held = visible[1].id;
    expect(tunnelRelay(stage, held, exit)).toBe(held);
    const without = relays.filter((relay) => relay.id !== held);
    stageEndpoints(stage, without, 31, () => 0);
    expect(tunnelRelay(stage, held, exit)).not.toBe(held);
  });

  it("returns over another far relay, across the route when one is in view", () => {
    const stage = staged(relays);
    const outbound = tunnelRelay(stage, null, exit)!;
    const across = visible.filter((relay) => side(relay.id) !== side(outbound));
    expect(across.length).toBeGreaterThan(0);
    expect(returnRelay(stage, null, outbound, exit)).toBe(furthest(across));
  });

  it("returns over the same side when it must, and over nothing with one relay", () => {
    const outbound = relays[0].id;
    const sameSide = relays.filter((relay) =>
      side(relay.id) === side(outbound)
    );
    expect(sameSide.length).toBeGreaterThan(1);
    const back = returnRelay(staged(sameSide), null, outbound, exit);
    expect(back).not.toBeNull();
    expect(back).not.toBe(outbound);
    expect(returnRelay(staged([relays[0]]), null, outbound, exit)).toBeNull();
  });

  it("keeps its return relay unless that one becomes the outbound", () => {
    const stage = staged(relays);
    const held = visible[1].id;
    expect(returnRelay(stage, held, relays[0].id, exit)).toBe(held);
    expect(returnRelay(stage, held, held, exit)).not.toBe(held);
  });
});
