import { type Accessor, createSignal } from "solid-js";
import type {
  KillswitchPolicy,
  KillswitchStatus,
  WorkerFailure,
} from "@src/services/vpnService.ts";

export const LOCKDOWN_ACTIVE = "Lockdown-Mode is active";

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
  other: "Gnosis VPN could not start. It retries automatically.",
};

/** A block that holds a connect the user started; only Disconnect lifts it. */
export function blocksForConnect(policy: KillswitchPolicy): boolean {
  return policy.type === "blocked" && policy.reason.type !== "lockdown";
}

/** Why traffic is blocked outside a tunnel, or null while nothing is blocked or a plain connect runs. */
export function killswitchNotice(
  killswitch: Pick<KillswitchStatus, "policy" | "settings">,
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

/** Without Tailscale the allowance does nothing; one already on stays switchable so it can be turned off. */
export function tailscaleSwitchIdle(killswitch: KillswitchStatus): boolean {
  const allowanceOn = killswitch.settings.allow_tailnet;
  return !killswitch.tailscale_installed && !allowanceOn;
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
