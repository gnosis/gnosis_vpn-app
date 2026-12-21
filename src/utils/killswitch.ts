import { type Accessor, createSignal } from "solid-js";
import type {
  KillswitchPolicy,
  KillswitchStatus,
} from "@src/services/vpnService.ts";

export const LOCKDOWN_ACTIVE = "Lockdown-Mode is active";

export interface KillswitchNotice {
  text: string;
  variant: "warning" | "critical";
  // Only the lockdown notice: the others ask for a Disconnect.
  dismissable: boolean;
}

/** A block that holds a connect the user started; only Disconnect lifts it. */
export function blocksForConnect(policy: KillswitchPolicy): boolean {
  return policy.type === "blocked" && policy.reason.type !== "lockdown";
}

/** Why traffic is blocked outside a tunnel, or null while nothing is blocked or a plain connect runs. */
export function killswitchNotice(
  killswitch: KillswitchStatus,
): KillswitchNotice | null {
  const { policy, settings } = killswitch;
  if (policy.type === "off" || policy.type === "connected") return null;
  const reason = policy.type === "blocked" ? policy.reason : null;
  if (reason?.type === "worker_failed") {
    return {
      text:
        `Gnosis VPN cannot reconnect: ${reason.error}. Internet stays blocked until you disconnect.`,
      variant: "critical",
      dismissable: false,
    };
  }
  if (reason?.type === "state_unreadable") {
    return {
      text:
        "Gnosis VPN cannot read its saved protection state. Internet stays blocked until you disconnect.",
      variant: "critical",
      dismissable: false,
    };
  }
  if (settings.lockdown) {
    return { text: LOCKDOWN_ACTIVE, variant: "warning", dismissable: true };
  }
  if (reason?.type === "reconnecting") {
    return {
      text: "Internet is blocked until Gnosis VPN reconnects",
      variant: "warning",
      dismissable: false,
    };
  }
  return null;
}

export interface LockdownGate {
  // True while the confirm dialog is up.
  asking: Accessor<boolean>;
  request: (on: boolean) => void;
  confirm: () => void;
  cancel: () => void;
}

/** Lockdown on waits for the user's confirm; lockdown off goes straight to the service. */
export function createLockdownGate(send: (on: boolean) => void): LockdownGate {
  const [asking, setAsking] = createSignal(false);
  return {
    asking,
    request: (on) => {
      if (on) {
        setAsking(true);
        return;
      }
      send(false);
    },
    confirm: () => {
      if (!asking()) return;
      setAsking(false);
      send(true);
    },
    cancel: () => setAsking(false),
  };
}
