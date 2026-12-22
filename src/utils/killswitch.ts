import { type Accessor, createSignal } from "solid-js";
import type {
  KillswitchPolicy,
  KillswitchSettings,
  KillswitchStatus,
  WorkerFailure,
} from "@src/services/vpnService.ts";

export const LOCKDOWN_ACTIVE = "Lockdown-Mode is active";

// Root applied the change; a restart would undo it until its retried write lands.
export const STATE_NOT_SAVED =
  "Gnosis VPN could not save this change. A restart may undo it; if this keeps happening, check disk space.";

// Unlike a connect or mode switch, root keeps the old settings when their write fails.
export const KILLSWITCH_NOT_SAVED =
  "Gnosis VPN could not save this change, so nothing changed. Check disk space.";

export const KILLSWITCH_REFUSED =
  "Gnosis VPN cannot read its saved protection state, so settings can't change right now.";

export const KILLSWITCH_FAILED =
  "Gnosis VPN could not turn on its protection, so it did not connect. Try again; if it keeps failing, restart the service.";

export interface KillswitchNotice {
  text: string;
  variant: "warning" | "critical";
  // Only the lockdown notice: the others ask for a Disconnect.
  dismissable: boolean;
}

// The app's own words: the service's sentences carry exit codes, which belong in logs.
const WORKER_FAILURE_TEXT: Record<WorkerFailure["type"], string> = {
  data_unavailable:
    "Gnosis VPN cannot access your data. Unlock your home folder; Gnosis VPN retries automatically.",
  identity_rejected:
    "Gnosis VPN cannot use its identity files: their permissions are wrong. It retries automatically.",
  invalid_config:
    "Gnosis VPN cannot start with its configuration. It retries automatically.",
  start_failed: "Gnosis VPN could not start. It retries automatically.",
};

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
      text: `${
        WORKER_FAILURE_TEXT[reason.cause.type]
      } Internet stays blocked until you disconnect.`,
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

/** What a settings switch's row says in place of its description, or null. */
export function killswitchRowNotice(
  setting: keyof KillswitchSettings,
  policy: KillswitchPolicy,
  notSaved: keyof KillswitchSettings | null,
): string | null {
  const stateUnreadable = policy.type === "blocked" &&
    policy.reason.type === "state_unreadable";
  if (stateUnreadable) return KILLSWITCH_REFUSED;
  if (notSaved === setting) return KILLSWITCH_NOT_SAVED;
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
