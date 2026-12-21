import { describe, expect, it } from "vitest";
import type {
  KillswitchPolicy,
  KillswitchSettings,
} from "@src/services/vpnService.ts";
import {
  blocksForConnect,
  createLockdownGate,
  killswitchNotice,
  LOCKDOWN_ACTIVE,
} from "./killswitch.ts";

const NO_SETTINGS: KillswitchSettings = {
  lockdown: false,
  lan_lockdown: false,
  allow_tailnet: false,
};
const LOCKDOWN: KillswitchSettings = { ...NO_SETTINGS, lockdown: true };

const blocked = (
  reason: Extract<KillswitchPolicy, { type: "blocked" }>["reason"],
): KillswitchPolicy => ({ type: "blocked", reason });
const workerFailed = blocked({ type: "worker_failed", error: "exit code 73" });
const stateUnreadable = blocked({ type: "state_unreadable" });
const reconnecting = blocked({ type: "reconnecting" });
const lockdown = blocked({ type: "lockdown" });

describe("blocksForConnect", () => {
  it("holds a connect for every block but lockdown's", () => {
    expect(blocksForConnect(reconnecting)).toBe(true);
    expect(blocksForConnect(workerFailed)).toBe(true);
    expect(blocksForConnect(stateUnreadable)).toBe(true);
    expect(blocksForConnect(lockdown)).toBe(false);
    expect(blocksForConnect({ type: "connecting" })).toBe(false);
    expect(blocksForConnect({ type: "off" })).toBe(false);
  });
});

describe("killswitchNotice", () => {
  it("says nothing while off or connected, lockdown or not", () => {
    for (const settings of [NO_SETTINGS, LOCKDOWN]) {
      expect(killswitchNotice({ policy: { type: "off" }, settings })).toBe(
        null,
      );
      expect(killswitchNotice({ policy: { type: "connected" }, settings }))
        .toBe(null);
    }
  });

  it("shows lockdown while blocked by it and while it reconnects", () => {
    for (
      const policy of [lockdown, reconnecting, { type: "connecting" } as const]
    ) {
      expect(killswitchNotice({ policy, settings: LOCKDOWN })).toEqual({
        text: LOCKDOWN_ACTIVE,
        variant: "warning",
        dismissable: true,
      });
    }
  });

  it("names a block kept for a reconnect without lockdown", () => {
    expect(killswitchNotice({ policy: reconnecting, settings: NO_SETTINGS }))
      .toMatchObject({ variant: "warning", dismissable: false });
    expect(
      killswitchNotice({
        policy: { type: "connecting" },
        settings: NO_SETTINGS,
      }),
    ).toBe(null);
  });

  it("shows the worker's error and asks for a Disconnect, over lockdown", () => {
    const notice = killswitchNotice({
      policy: workerFailed,
      settings: LOCKDOWN,
    });
    expect(notice?.text).toContain("exit code 73");
    expect(notice?.text).toContain("disconnect");
    expect(notice?.variant).toBe("critical");
    expect(notice?.dismissable).toBe(false);
  });

  it("says the saved state is unreadable, over lockdown", () => {
    const notice = killswitchNotice({
      policy: stateUnreadable,
      settings: LOCKDOWN,
    });
    expect(notice?.text).toContain("cannot read its saved protection state");
    expect(notice?.variant).toBe("critical");
  });
});

describe("createLockdownGate", () => {
  const gateWithLog = () => {
    const sent: boolean[] = [];
    return { sent, gate: createLockdownGate((on) => sent.push(on)) };
  };

  it("asks before switching lockdown on and sends only after the confirm", () => {
    const { sent, gate } = gateWithLog();
    gate.request(true);
    expect(gate.asking()).toBe(true);
    expect(sent).toEqual([]);

    gate.confirm();
    expect(gate.asking()).toBe(false);
    expect(sent).toEqual([true]);
  });

  it("sends nothing when the user goes back", () => {
    const { sent, gate } = gateWithLog();
    gate.request(true);
    gate.cancel();
    expect(gate.asking()).toBe(false);
    expect(sent).toEqual([]);
  });

  it("switches lockdown off without asking", () => {
    const { sent, gate } = gateWithLog();
    gate.request(false);
    expect(gate.asking()).toBe(false);
    expect(sent).toEqual([false]);
  });

  it("ignores a confirm nobody was asked for", () => {
    const { sent, gate } = gateWithLog();
    gate.confirm();
    expect(sent).toEqual([]);
  });
});
