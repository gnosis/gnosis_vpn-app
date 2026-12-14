import {
  formatWarmupStatus,
  isDeployingSafeRunMode,
  isPreparingSafeRunMode,
  isRunningRunMode,
  type PreparingSafe,
  type StartupIssue,
  type StatusResponse,
  warmupProgress,
} from "@src/services/vpnService.ts";
import { logWarn } from "@src/utils/appLog.ts";
import {
  isConnectRefused,
  isSelectable,
  rankContext,
} from "@src/utils/destinations.ts";

export enum AppScreen {
  Initialization = "initialization",
  Main = "main",
  Onboarding = "onboarding",
  Synchronization = "synchronization",
  ServiceNotRunning = "serviceNotRunning",
}

export type SyncPhaseIndex = 0 | 1 | 2;

/** Screen to show, its status line, and the issue a retrying sync waits to recover from. */
export type ScreenChoice = [AppScreen, string, StartupIssue | null];

/** How long a stuck startup sync waits for a route before moving on. */
export const MAXIMUM_DELAY_TIME = 5 * 60 * 1000;

/** Nothing to interact with until one destination is connectable. */
function findDelayReason(status: StatusResponse): string | null {
  const known = status.destinations.filter((ds) => ds.route_health !== null);
  if (known.length === 0) {
    // The worker reports running before discovery has found or checked any exit.
    return isRunningRunMode(status.run_mode) ? "Looking for exits" : null;
  }
  const context = rankContext(status);
  if (known.some((ds) => isSelectable(ds, context))) return null;
  const refused =
    known.filter((ds) =>
      ds.route_health !== null && isConnectRefused(ds.route_health.state)
    ).length;
  if (refused === known.length) return null;
  const waiting = known.length - refused;
  return `Looking for a route to ${waiting} destination${
    waiting > 1 ? "s" : ""
  }`;
}

// Daemon only deploys once the node holds the recommended balance.
function isUnderfunded(safe: PreparingSafe): boolean {
  const rec = safe.balance_recommendation;
  if (!rec) return false;
  return safe.node_xdai < rec.xdai || safe.node_wxhopr < rec.wxhopr;
}

/** A failed safe deployment the daemon retries by itself, without the user topping up. */
function retryingSafeDeployment(status: StatusResponse): StartupIssue | null {
  const runMode = status.run_mode;
  if (!isPreparingSafeRunMode(runMode)) return null;
  const safe = runMode;
  if (!safe.issue || isUnderfunded(safe)) return null;
  return safe.issue;
}

export function detectSyncPhase(
  response: StatusResponse,
): SyncPhaseIndex | null {
  const { run_mode } = response;
  if (isDeployingSafeRunMode(run_mode)) return 0;
  if (warmupProgress(run_mode)) return 1;
  if (findDelayReason(response)) return 2;
  return null;
}

/** Picks the screen for one app run; the sync screen is only shown on the way to main. */
export function createScreenSelector(): (
  status: StatusResponse,
) => ScreenChoice {
  let delayingSince: number | null = null;
  // Spent once a running daemon reaches main; the sync screen has no Disconnect button.
  let syncScreenSpent = false;
  let safeDeployStarted = false;

  return function selectScreen(status: StatusResponse): ScreenChoice {
    const runMode = status.run_mode;
    if (runMode.type === "shutdown") {
      return [AppScreen.Main, "Shutdown", null];
    }
    if (isPreparingSafeRunMode(runMode)) {
      const deployError = retryingSafeDeployment(status);
      if (!syncScreenSpent && safeDeployStarted && deployError) {
        return [
          AppScreen.Synchronization,
          "Safe deployment failed, retrying",
          deployError,
        ];
      }
      // A node being onboarded has no connection, so its sync is due again.
      syncScreenSpent = false;
      delayingSince = null;
      return [AppScreen.Onboarding, "Onboarding", null];
    }
    if (syncScreenSpent) {
      return [AppScreen.Main, "Moving on", null];
    }
    // Onboarding or sync is unknown until the daemon finds (or misses) a Safe.
    if (runMode.type === "init") {
      return [
        AppScreen.Initialization,
        "Checking for an existing safe",
        runMode.issue,
      ];
    }

    if (isDeployingSafeRunMode(runMode)) {
      safeDeployStarted = true;
      return [AppScreen.Synchronization, "Safe deployment ongoing", null];
    }
    const warmup = warmupProgress(runMode);
    if (warmup) {
      return [
        AppScreen.Synchronization,
        formatWarmupStatus(warmup.stage),
        warmup.issue,
      ];
    }
    // Only a running daemon spends the sync screen: the app sees not_running before it starts the worker.
    const moveOn = (): ScreenChoice => {
      syncScreenSpent = isRunningRunMode(runMode);
      return [AppScreen.Main, "Moving on", null];
    };

    // delay initial screen as long as no interaction makes sense
    const delay = findDelayReason(status);
    if (!delay) {
      // The budget is per wait: a later one must not start already spent.
      delayingSince = null;
      return moveOn();
    }
    delayingSince ??= Date.now();
    if (Date.now() - delayingSince > MAXIMUM_DELAY_TIME) {
      logWarn(
        `Initial sync still "${delay}" after ${
          MAXIMUM_DELAY_TIME / 60_000
        } minutes, moving on`,
      );
      return moveOn();
    }
    return [AppScreen.Synchronization, delay, null];
  };
}
