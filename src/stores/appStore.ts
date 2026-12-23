import { batch, createEffect, createRoot } from "solid-js";
import { createStore, reconcile, type Store } from "solid-js/store";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import {
  resolveChannelResync,
  resolveEndOfLife,
  resolveUpdateDecision,
} from "@src/utils/updateAvailability.ts";
import {
  getToolkitInfo,
  TOOLKIT_MISSING,
  TOOLKIT_TOO_OLD,
} from "@src/services/toolkit.ts";

import {
  type BalanceResponse,
  BalanceResponseSchema,
  type Connection,
  connectionDestination,
  type Destination,
  type DestinationState,
  type Disconnecting,
  IN_USE_BY_OTHER_USER_ERROR,
  type KillswitchSettings,
  type KillswitchStatus,
  type Mode,
  type ProbeView,
  type RunMode,
  SERVICE_NOT_RUNNING_ERROR,
  type ServiceInfo,
  ServiceInfoSchema,
  type SetModeResponse,
  type StartupIssue,
  StateNotSavedError,
  type StatusResponse,
  StatusResponseSchema,
  VPNService,
  warmupProgress,
} from "@src/services/vpnService.ts";
import {
  createDestinationMode,
  type DestinationMode,
  type DestinationModeHandle,
  effectiveActive,
  type ModeAppState,
} from "@src/stores/destinationMode.ts";
import {
  hoverQuickProbe,
  IDLE_SCHEDULE,
  nextQuickProbe,
  quickProbeAnswered,
} from "@src/stores/quickProbeScheduler.ts";
import { nextProbeCommand, type ProbeCommand } from "@src/stores/userProbe.ts";
import {
  logError,
  logInfo,
  logMessage as log,
  logStatus,
  logWarn,
} from "@src/utils/appLog.ts";
import {
  destinationLabel,
  formatRouteHealthPhase,
  getPreferredAvailabilityChangeMessage,
  pickStartupTarget,
  rankContext,
} from "@src/utils/destinations.ts";

import { type EndOfLife, useSettingsStore } from "@src/stores/settingsStore.ts";
import { deriveVPNStatus } from "@src/utils/status.ts";
import { isUnfunded } from "@src/utils/connectStage.ts";
import { shortAddress } from "../utils/shortAddress.ts";
import { stepTowardsFloor } from "@src/utils/syncProgress.ts";
import {
  AppScreen,
  createScreenSelector,
  detectSyncPhase,
  MAXIMUM_DELAY_TIME,
  type SyncPhaseIndex,
} from "@src/stores/screenSelector.ts";

export { AppScreen };

/** Whether the toolkit could be used. `unknown` is "not probed yet" and nothing
 * else: a probe that ran and failed is `failed`, which the Update page explains. */
export type ToolkitStatus = "unknown" | "ok" | "missing" | "tooOld" | "failed";

export interface ToolkitState {
  status: ToolkitStatus;
  /** The updater's own version, when it answered. */
  version: string | null;
  /** The installed package as the updater read it from the version file. */
  packageVersion: string | null;
}

export interface AppState {
  currentScreen: AppScreen;
  serviceInfo: ServiceInfo | null;
  availableDestinations: Destination[];
  destinations: Record<string, DestinationState>;
  connection: Connection;
  disconnecting: Disconnecting[];
  // The connection's probe first, then the user probe, which follows the active destination.
  probes: ProbeView[];
  isLoading: boolean;
  error?: string;
  runMode: RunMode | null;
  vpnStatus: string;
  warmupStatus: string;
  syncProgress: number;
  syncRecoveryReason: StartupIssue | null;
  isUpdateAvailable: boolean;
  availableVersion: string | null;
  // Set only while the stored verdict covers the installed package.
  endOfLife: EndOfLife | null;
  targetDestination: string | null;
  // Data an exit sets aside per connection; null until the node runs.
  pixChunkBytes: number | null;
  // wxHOPR per byte of exit traffic, in every run mode; 0n until a status reports it.
  pixPricePerByte: bigint;
  // The service's recently connected exits, newest first.
  recent: string[];
  // The mode the service runs; the bootstrap mode switch shows it.
  serviceMode: Mode;
  // Whether the service has a bootstrap node set; the setting shows only then.
  bootstrapAvailable: boolean;
  // Another VPN's up tunnels; Connect is refused while any is listed.
  otherVpns: string[];
  // The service's firewall policy and settings; the settings switches show these.
  killswitch: KillswitchStatus;
  // The switch whose last change root could not save; the next change clears it.
  killswitchNotSaved: keyof KillswitchSettings | null;
  // Where root's last change went unsaved to disk; the next saved connect, disconnect or mode switch clears it.
  stateNotSaved: "connection" | "mode" | null;
  // Root refused the last Connect click because it could not apply the block; the next click clears it.
  killswitchFailed: boolean;
  balance: BalanceResponse | null;
  // The installed package version everything update-facing keys off: the toolkit's
  // read of the version file, falling back to the daemon's for older installs.
  packageVersion: string | null;
  toolkit: ToolkitState;
  // The destination the card shows and Connect targets — see docs/destinationMode.md
  mode: DestinationMode;
}

type AppActions = {
  initializeApp: () => Promise<void>;
  setScreen: (screen: AppScreen) => void;
  // `auto`: whose pick the tunnel is, for a switch confirmed while connected
  connect: (targetId: string, auto?: boolean) => Promise<void>;
  disconnect: () => Promise<void>;
  // Switches the service's mode; a switch disconnects.
  setBootstrapMode: (on: boolean) => Promise<void>;
  // Sends only the given settings; the switches then show what the service answers.
  setKillswitch: (change: Partial<KillswitchSettings>) => Promise<void>;
  destinationListOpened: () => void;
  // The pointer rests on this exit's row in the list, or left it (null).
  exitHovered: (id: string | null) => void;
  destinationListClosed: (picked: string | null) => void;
  autoResumed: () => void;
  // `switchTo`: the exit a switch while connected would go to, previewed by the user probe
  exitCostOpened: (switchTo: string | null) => void;
  exitCostClosed: () => void;
  refreshToolkit: () => Promise<void>;
};

type AppStoreTuple = readonly [Store<AppState>, AppActions];

type StatusEvent = {
  payload: { Ok: StatusResponse | null } | { Err: string };
  id: number;
  event: string;
};

type BalanceEvent = {
  payload: { Ok: BalanceResponse | null } | { Err: string };
  id: number;
  event: string;
};

function initialState(): AppState {
  return {
    availableDestinations: [],
    connection: { type: "disconnected" },
    currentScreen: AppScreen.Initialization,
    destinations: {},
    disconnecting: [],
    probes: [],
    error: undefined,
    isLoading: false,
    runMode: null,
    serviceInfo: null,
    vpnStatus: "ServiceUnavailable",
    warmupStatus: "",
    syncProgress: 0,
    syncRecoveryReason: null,
    isUpdateAvailable: false,
    availableVersion: null,
    endOfLife: null,
    targetDestination: null,
    pixChunkBytes: null,
    pixPricePerByte: 0n,
    recent: [],
    serviceMode: "normal",
    bootstrapAvailable: false,
    otherVpns: [],
    killswitch: {
      policy: { type: "off" },
      settings: { lockdown: false, lan_lockdown: false },
    },
    killswitchNotSaved: null,
    stateNotSaved: null,
    killswitchFailed: false,
    balance: null,
    packageVersion: null,
    toolkit: { status: "unknown", version: null, packageVersion: null },
    mode: {
      active: null,
      mode: { mode: "auto", pending: null },
      listOpen: false,
      confirming: false,
      preferredLocation: null,
      resumeLastSession: true,
      quickProbe: null,
    },
  };
}

// Phase boundaries and expected durations for sync progress estimation.
// floor/ceiling are % values; durationMs is the expected phase duration.
// Calibrated 2026-10-12 on jura-prod (fresh onboarding): safe 45s, warmup 30s, delay 97s.
const SYNC_PHASES = [
  { floor: 0, ceiling: 25, durationMs: 60_000 }, // DeployingSafe
  { floor: 25, ceiling: 40, durationMs: 45_000 }, // Warmup
  // Tied to MAXIMUM_DELAY_TIME: the bar hits 100% when the selector gives up waiting.
  { floor: 40, ceiling: 100, durationMs: MAXIMUM_DELAY_TIME }, // Channels/peers delay
] as const;

export function createAppStore(): AppStoreTuple {
  const [state, setState] = createStore<AppState>(initialState());

  let unlistenServiceInfo: (() => void) | undefined;
  let unlistenStatusUpdate: (() => void) | undefined;
  let unlistenBalanceUpdate: (() => void) | undefined;
  let activeSyncPhase: SyncPhaseIndex | null = null;
  let syncPhaseStartTime = 0;
  let syncPhaseStartProgress = 0;
  let recovering = false;
  // Taken on the first recovering tick; a retry pauses any floor climb.
  let recoveryStart: { at: number; progress: number } | null = null;
  let syncTimer: ReturnType<typeof setInterval> | undefined;
  let catchUpTarget: number | null = null;
  let floorClimb: { at: number; from: number; floor: number } | null = null;
  let pendingScreenTransition: AppScreen | null = null;
  const selectScreen = createScreenSelector();

  const CATCH_UP_SPEED = 6.6; // % per 100ms tick, only for the final run to 100
  const TICK_INTERVAL = 100; // ms
  const CEILING_CREEP = 0.01; // % per second at a phase ceiling, so the counter never freezes

  const tickSyncProgress = () => {
    const current = state.syncProgress;
    if (catchUpTarget !== null) {
      const next = Math.min(current + CATCH_UP_SPEED, catchUpTarget);
      setState("syncProgress", next);
      if (next >= catchUpTarget) {
        catchUpTarget = null;
        if (pendingScreenTransition !== null) {
          setState("currentScreen", pendingScreenTransition);
          pendingScreenTransition = null;
          stopSyncProgress();
        }
      }
      return;
    }
    if (activeSyncPhase === null) return;
    if (recovering) {
      recoveryStart ??= { at: Date.now(), progress: current };
      const creepSeconds = Math.floor((Date.now() - recoveryStart.at) / 1000);
      setState(
        "syncProgress",
        Math.min(100, recoveryStart.progress + creepSeconds * CEILING_CREEP),
      );
      return;
    }
    if (floorClimb !== null) {
      const next = stepTowardsFloor(
        floorClimb.from,
        floorClimb.floor,
        Date.now() - floorClimb.at,
      );
      setState("syncProgress", next);
      if (next >= floorClimb.floor) {
        // The phase's own budget starts at its floor, or the estimate would leap ahead by the climb's time.
        syncPhaseStartProgress = floorClimb.floor;
        syncPhaseStartTime = Date.now();
        floorClimb = null;
      }
      return;
    }
    const phase = SYNC_PHASES[activeSyncPhase];
    const elapsed = Date.now() - syncPhaseStartTime;
    // A regression (2→1) can start above this phase's ceiling: creep from there at once.
    const startsAtCeiling = syncPhaseStartProgress >= phase.ceiling;
    const linear = syncPhaseStartProgress +
      (elapsed / phase.durationMs) * (phase.ceiling - syncPhaseStartProgress);
    const base = startsAtCeiling
      ? syncPhaseStartProgress
      : Math.min(linear, phase.ceiling);
    const creepMs = startsAtCeiling
      ? elapsed
      : Math.max(0, elapsed - phase.durationMs);
    const next = Math.min(
      100,
      base + Math.floor(creepMs / 1000) * CEILING_CREEP,
    );
    setState("syncProgress", Math.max(current, next));
  };

  // Below the phase floor (an earlier phase ended early, or sync starts mid-process), climb to it 1% per step.
  const enterSyncPhase = (next: SyncPhaseIndex | null) => {
    if (next === null || activeSyncPhase === next) return;
    logInfo(`Sync phase ${next} entered`);
    // A completed earlier sync left progress at 100.
    if (activeSyncPhase === null) setState("syncProgress", 0);
    const { floor } = SYNC_PHASES[next];
    syncPhaseStartProgress = Math.max(floor, state.syncProgress);
    floorClimb = state.syncProgress < floor
      ? { at: Date.now(), from: state.syncProgress, floor }
      : null;
    activeSyncPhase = next;
    syncPhaseStartTime = Date.now();
    // Recapture, or recovery would resume from the old phase's progress.
    recoveryStart = null;
    if (!syncTimer) {
      syncTimer = setInterval(tickSyncProgress, TICK_INTERVAL);
    }
  };

  // Animate to 100% then transition to the next screen.
  const completeSyncAndTransition = (screen: AppScreen) => {
    logInfo(`Sync complete, transitioning to ${screen} screen`);
    pendingScreenTransition = screen;
    catchUpTarget = 100;
    if (!syncTimer) {
      syncTimer = setInterval(tickSyncProgress, TICK_INTERVAL);
    }
  };

  /**
   * stops sync progress ticks
   * syncing is reset via initializeApp function if needed
   */
  const stopSyncProgress = () => {
    clearInterval(syncTimer);
    syncTimer = undefined;
    activeSyncPhase = null;
    recovering = false;
    catchUpTarget = null;
    floorClimb = null;
    pendingScreenTransition = null;
  };

  const [settings, settingsActions] = useSettingsStore();

  // destinationMode.ts snapshots settings once at creation, so wait for real hydrated values.
  let destinationMode: DestinationModeHandle | undefined;
  // A status can arrive before hydration; replay it once the handle exists.
  let pendingModeAppState: ModeAppState | undefined;

  // Creates once, then only mirrors — must never call applyStatusUpdate here, or this effect (which reads destinationMode.model) retriggers itself forever.
  createEffect(() => {
    if (!destinationMode) {
      if (!settingsActions.hydrated()) return;
      destinationMode = createDestinationMode({
        preferredLocation: settings.preferredLocation,
      });
      if (pendingModeAppState) {
        destinationMode.applyStatusUpdate(pendingModeAppState);
      }
    }
    batch(() => setState("mode", reconcile({ ...destinationMode!.model })));
  });

  const criticalError = (message: string) =>
    resetToScreen(AppScreen.Initialization, message);

  // Drops everything the daemon told us; `screen` is the one that explains why.
  const resetToScreen = (screen: AppScreen, message: string) => {
    // status errors repeat every poll tick; log only when the message changes
    if (state.error !== message) logError(message);
    dropDaemonState(screen);
    setState("error", message);
  };

  // A known state, not an error: a set `error` would flash on the initialization screen during its minimum display time.
  const showServiceNotRunning = () => {
    if (state.currentScreen === AppScreen.ServiceNotRunning) return;
    logInfo("Gnosis VPN service is not running");
    dropDaemonState(AppScreen.ServiceNotRunning);
  };

  // Somebody else's worker is a known state, not an error; nothing of theirs stays on screen.
  const showInUseByOtherUser = () => {
    if (state.vpnStatus === "InUseByOtherUser") return;
    logInfo("VPN in use by another user on this computer");
    dropDaemonState(AppScreen.Main);
    setState("vpnStatus", "InUseByOtherUser");
  };

  const dropDaemonState = (screen: AppScreen) => {
    stopSyncProgress();
    const savedServiceInfo = state.serviceInfo;
    // The toolkit probe does not go through the daemon (it reads the version
    // file itself), so a daemon error says nothing about its result: keep it.
    const savedToolkit = { ...state.toolkit };
    const savedPackageVersion = state.packageVersion;
    // One reconcile, so App.tsx never sees an intermediate screen.
    setState(reconcile({ ...initialState(), currentScreen: screen }));
    setState("serviceInfo", savedServiceInfo);
    setState("toolkit", savedToolkit);
    setState("packageVersion", savedPackageVersion);
    destinationMode?.reset({
      preferredLocation: settings.preferredLocation,
    });
  };

  const processStatusResponse = (response: StatusResponse) => {
    const [screen, warmupStatus, recoveryReason] = selectScreen(response);
    const warmupIssue = warmupProgress(response.run_mode)?.issue;
    // The daemon retries warmup and the safe lookup; only past those screens is that fatal.
    if (
      warmupIssue &&
      screen !== AppScreen.Synchronization &&
      screen !== AppScreen.Initialization
    ) {
      criticalError(warmupIssue.message);
      return;
    }
    if (
      recoveryReason &&
      state.syncRecoveryReason?.message !== recoveryReason.message
    ) {
      logError(recoveryReason.message);
    }
    setState("syncRecoveryReason", recoveryReason);
    if (recoveryReason && !recovering) {
      recovering = true;
      recoveryStart = null;
    } else if (!recoveryReason && recovering) {
      // The retry redoes the phase's work, so its budget restarts from here.
      recovering = false;
      // A paused climb would jump to the floor; the restarted budget covers that ground.
      floorClimb = null;
      syncPhaseStartProgress = state.syncProgress;
      syncPhaseStartTime = Date.now();
    }

    if (screen === AppScreen.Synchronization) {
      enterSyncPhase(detectSyncPhase(response));
    } else if (
      state.currentScreen === AppScreen.Synchronization &&
      pendingScreenTransition === null
    ) {
      completeSyncAndTransition(screen);
    } else if (pendingScreenTransition === null) {
      stopSyncProgress();
    }
    const destinations = Object.fromEntries(
      response.destinations.map((ds) => [ds.destination.id, ds]),
    );
    const availableDestinations = response.destinations.map(
      (ds) => ds.destination,
    );
    logStateChange(response, destinations);
    logPrefMsg(availableDestinations);
    logStatus(response);
    setState("error", undefined);
    if (pendingScreenTransition === null) {
      setState("currentScreen", screen);
    }
    setState("warmupStatus", warmupStatus);
    setState("runMode", reconcile(response.run_mode));
    setState("destinations", reconcile(destinations));
    setState("targetDestination", response.target);
    setState("pixChunkBytes", response.pix_chunk_bytes);
    setState("pixPricePerByte", response.pix_price_per_byte);
    setState("recent", reconcile(response.recent));
    setState("serviceMode", response.mode);
    setState("bootstrapAvailable", response.bootstrap_available);
    setState("otherVpns", reconcile(response.other_vpns));
    setState("killswitch", reconcile(response.killswitch));
    setState("connection", reconcile(response.connection));
    setState("disconnecting", reconcile(response.disconnecting));
    setState("probes", reconcile(response.probes));
    setState("vpnStatus", deriveVPNStatus(response));
    setState("availableDestinations", availableDestinations);

    pendingModeAppState = {
      availableDestinations,
      destinations,
      connection: response.connection,
      probes: response.probes,
      recent: response.recent,
    };
    destinationMode?.applyStatusUpdate(pendingModeAppState);
    maybeConnectOnStartup(pendingModeAppState);
    syncProbe(pendingModeAppState);
    runQuickProbes(pendingModeAppState);
    runHoverQuickProbe(pendingModeAppState);
    runAutoSearch(pendingModeAppState);
    stopWhenUnfunded(response.connection);
  };

  // One disconnect per unfunded attempt; rearmed once the daemon stops reporting it.
  let unfundedStopIssued = false;
  const stopWhenUnfunded = (connection: Connection) => {
    if (!isUnfunded(connection)) {
      unfundedStopIssued = false;
      return;
    }
    if (unfundedStopIssued) return;
    unfundedStopIssued = true;
    logWarn("Not enough funds to pay the exit, disconnecting");
    void actions.disconnect();
  };

  // The exit a switching cost view shows; see docs/destinationMode.md, Probing.
  let switchPreview: string | null = null;
  let lastProbeCommand: { command: ProbeCommand; at: number } | null = null;

  const syncProbe = (status: ModeAppState | undefined) => {
    const mode = destinationMode?.model;
    if (!mode || !status) return;
    const now = Date.now();
    const command = nextProbeCommand({
      mode,
      switchPreview,
      status,
      last: lastProbeCommand,
      now,
    });
    if (command === null) return;
    lastProbeCommand = { command, at: now };
    if (command.type === "unprobe") {
      VPNService.unprobe()
        .then((response) => logInfo(`Unprobe: ${response.type}`))
        .catch((error) => logWarn(`Unprobe failed: ${error}`));
      return;
    }
    const id = command.id;
    VPNService.probe(id)
      .then((response) => logInfo(`Probe ${id}: ${response.type}`))
      .catch((error) => logWarn(`Probe ${id} failed: ${error}`));
  };

  createEffect(() => {
    // Tracks the mirrored mode so a pick, an auto commit or a connect re-points the probe.
    effectiveActive(state.mode, Date.now());
    void state.mode.mode.mode;
    syncProbe(pendingModeAppState);
  });

  let quickProbes = IDLE_SCHEDULE;

  /** One quick probe at a time while the list is open; see docs/destinationMode.md, Probing. */
  const runQuickProbes = (status: ModeAppState) => {
    if (!destinationMode?.model.listOpen) return;
    const now = Date.now();
    const activeId = effectiveActive(destinationMode.model, now);
    const next = nextQuickProbe(quickProbes, status, activeId, now);
    quickProbes = next.schedule;
    if (next.issue === null) return;
    const id = next.issue;
    VPNService.quickProbe(id)
      .then((response) => {
        const accepted = response.type === "checking";
        quickProbes = quickProbeAnswered(quickProbes, id, accepted);
        if (!accepted) logInfo(`Quick probe ${id}: ${response.type}`);
      })
      .catch((error) => {
        quickProbes = quickProbeAnswered(quickProbes, id, false);
        logWarn(`Quick probe ${id} failed: ${error}`);
      });
  };

  let hovered: string | null = null;

  const runHoverQuickProbe = (status: ModeAppState | undefined) => {
    if (!status || !destinationMode?.model.listOpen) return;
    const now = Date.now();
    const activeId = effectiveActive(destinationMode.model, now);
    const id = hoverQuickProbe(status, hovered, activeId, now);
    if (id === null) return;
    VPNService.quickProbe(id)
      .then((response) => logInfo(`Hover quick probe ${id}: ${response.type}`))
      .catch((error) => logWarn(`Hover quick probe ${id} failed: ${error}`));
  };

  /** Auto asks for a better exit's check; the daemon's running check is the only dedup, the score carries the result. */
  const runAutoSearch = (status: ModeAppState) => {
    const id = destinationMode?.model.quickProbe ?? null;
    if (id === null) return;
    const checkingSince =
      status.destinations[id]?.route_health?.quick_probing_since ?? null;
    if (checkingSince !== null) return;
    VPNService.quickProbe(id)
      .then((response) =>
        logInfo(`Auto search quick probe ${id}: ${response.type}`)
      )
      .catch((error) =>
        logWarn(`Auto search quick probe ${id} failed: ${error}`)
      );
  };

  let modeRequestInFlight = false;
  let killswitchRequestInFlight = false;
  // One shot per launch, like preferredLocation: spent once a session is live or something is ready to connect.
  let startupConnectDone = false;
  const maybeConnectOnStartup = (status: ModeAppState) => {
    if (startupConnectDone || !settingsActions.hydrated()) return;
    if (!settings.connectOnStartup) {
      startupConnectDone = true;
      return;
    }
    const sessionLive = connectionDestination(status.connection) !== null;
    if (sessionLive) {
      startupConnectDone = true;
      return;
    }
    const target = pickStartupTarget(
      status,
      settings.preferredLocation,
      status.recent[0] ?? null,
      rankContext(status),
    );
    if (target === null) return;
    startupConnectDone = true;
    log("Connect on startup");
    void actions.connect(target);
  };

  const logStateChange = (
    response: StatusResponse,
    destinations: Record<string, DestinationState>,
  ) => {
    const display = (id: string): string => {
      const dest = destinations[id]?.destination;
      const label = dest ? destinationLabel(dest) : id;
      const short = dest ? shortAddress(dest.address) : "";
      return short ? `${label} - ${short}` : label;
    };
    const prev = state.connection;
    const next = response.connection;
    const destinationChanged =
      connectionDestination(prev) !== connectionDestination(next);
    const typeChanged = prev.type !== next.type;
    // An issue's retries count up, so each one is logged.
    const progress = (c: Connection): string | null => {
      if (!("step" in c) || c.step === null) return null;
      if (!c.issue) return c.step;
      const { kind, attempts, message } = c.issue;
      const kindText = "reason" in kind
        ? `${kind.type}/${kind.reason}`
        : kind.type;
      return `${c.step}, ${kindText} (retry ${attempts}): ${message}`;
    };
    const progressChanged = typeChanged || progress(prev) !== progress(next);

    if (next.type === "connecting" && (destinationChanged || progressChanged)) {
      log(`Connecting: ${display(next.destination)} - ${progress(next)}`);
    }

    // Step-less reconnects (waiting on route health) are logged by appLog's logStatus.
    if (
      next.type === "reconnecting" && next.step &&
      (destinationChanged || progressChanged)
    ) {
      log(`Reconnecting: ${display(next.destination)} - ${progress(next)}`);
    }

    const newlyConnected = next.type === "connected" &&
      (typeChanged || destinationChanged);
    if (newlyConnected) {
      log(`Connected: ${display(next.destination)}`);
    }

    const prevDisconnectingMap = new Map(
      state.disconnecting.map((d) => [d.destination, d.phase]),
    );
    for (const d of response.disconnecting) {
      const prevPhase = prevDisconnectingMap.get(d.destination);
      if (prevPhase === undefined || prevPhase !== d.phase) {
        log(`Disconnecting: ${display(d.destination)} - ${d.phase}`);
      }
    }
  };

  const logPrefMsg = (availableDestinations: Destination[]) => {
    const prefMsg = getPreferredAvailabilityChangeMessage(
      state.availableDestinations,
      availableDestinations,
      settings.preferredLocation,
    );
    if (prefMsg) log(prefMsg);
  };

  // Asks the toolkit for its version and the package's. Failing is a state the
  // Settings page explains, never an error screen. One probe at a time.
  let toolkitProbe: Promise<void> | undefined;
  const refreshToolkit = (): Promise<void> => {
    if (toolkitProbe) return toolkitProbe;
    toolkitProbe = (async () => {
      try {
        const info = await getToolkitInfo();
        setState("toolkit", {
          status: "ok",
          version: info.version,
          packageVersion: info.package_version,
        });
      } catch (e) {
        const status: ToolkitStatus = e === TOOLKIT_MISSING
          ? "missing"
          : e === TOOLKIT_TOO_OLD
          ? "tooOld"
          : "failed";
        if (status === "failed") logWarn(`Toolkit probe failed: ${e}`);
        setState("toolkit", { status, version: null, packageVersion: null });
      } finally {
        toolkitProbe = undefined;
      }
    })();
    return toolkitProbe;
  };

  const actions = {
    initializeApp: async () => {
      stopSyncProgress();
      setState("syncProgress", 0);
      // Independent of the daemon: the toolkit reads the version file itself,
      // so the package version is known even when the daemon is down.
      void refreshToolkit();
      if (unlistenServiceInfo) {
        unlistenServiceInfo();
        unlistenServiceInfo = undefined;
      }
      if (unlistenStatusUpdate) {
        unlistenStatusUpdate();
        unlistenStatusUpdate = undefined;
      }
      if (unlistenBalanceUpdate) {
        unlistenBalanceUpdate();
        unlistenBalanceUpdate = undefined;
      }

      try {
        unlistenServiceInfo = await listen<unknown>("service_info", (event) => {
          const parsed = ServiceInfoSchema.safeParse(
            (event as { payload: unknown }).payload,
          );
          if (parsed.success) {
            setState("serviceInfo", parsed.data);
          } else {
            const issues = parsed.error.issues
              .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
              .join("; ");
            criticalError(`Invalid service_info event: ${issues}`);
          }
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        criticalError("Failed to listen for service_info updates: " + errorMsg);
      }

      const listenCb = (event: unknown) => {
        // Installed but not started: its own screen, not the critical one.
        if (isServiceNotRunning(event as StatusEvent)) {
          showServiceNotRunning();
          return;
        }
        if (isInUseByOtherUser(event as StatusEvent)) {
          showInUseByOtherUser();
          return;
        }
        let statusResp: StatusResponse | void;
        try {
          statusResp = incomingStatusEvent(event as StatusEvent);
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          criticalError("Error processing status update: " + errorMsg);
          return;
        }

        if (!statusResp) {
          criticalError("Received empty status response");
          return;
        }

        processStatusResponse(statusResp);
      };

      try {
        unlistenStatusUpdate = await listen<Promise<StatusResponse | null>>(
          "status",
          listenCb,
        );
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        criticalError("Failed to listen for status updates: " + errorMsg);
        return;
      }

      const balanceListenCb = (event: unknown) => {
        const balEvent = event as BalanceEvent;
        if ("Ok" in balEvent.payload) {
          const parsed = balEvent.payload.Ok === null
            ? null
            : BalanceResponseSchema.safeParse(balEvent.payload.Ok);
          if (parsed === null) {
            // Transient daemon hiccup (Balance(Err) / WorkerOffline tick):
            // keep the last-known balance instead of dropping the UI back to
            // the issue-only fallback. criticalError still resets everything.
          } else if (parsed && parsed.success) {
            setState("balance", parsed.data);
          } else if (parsed) {
            const issues = parsed.error.issues
              .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
              .join("; ");
            criticalError(`Invalid balance response: ${issues}`);
          }
        } else {
          // backend already persists balance failures; devtools only
          console.error("Balance polling error", balEvent.payload.Err);
        }
      };

      try {
        unlistenBalanceUpdate = await listen<unknown>(
          "balance",
          balanceListenCb,
        );
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        logError("Failed to listen for balance updates: " + errorMsg);
      }

      try {
        const cached = await invoke<{
          status: { Ok: StatusResponse } | { Err: string };
          balance: { Ok: BalanceResponse } | { Err: string };
          service_info: unknown;
        }>("get_cached_state");

        try {
          listenCb({ payload: cached.status, id: -1, event: "status" });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          criticalError("Failed to hydrate status: " + msg);
        }
        try {
          balanceListenCb({
            payload: cached.balance,
            id: -1,
            event: "balance",
          });
        } catch (err) {
          logWarn(`Failed to hydrate balance: ${err}`);
        }
        if (cached.service_info) {
          const parsed = ServiceInfoSchema.safeParse(cached.service_info);
          if (parsed.success) {
            setState("serviceInfo", parsed.data);
          } else {
            const issues = parsed.error.issues
              .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
              .join("; ");
            criticalError(`Invalid service_info cache: ${issues}`);
          }
        }
      } catch (err) {
        logWarn(`get_cached_state unavailable: ${err}`);
      }
    },

    setScreen: (screen: AppScreen) => setState("currentScreen", screen),

    connect: async (targetId: string, auto?: boolean) => {
      setState("isLoading", true);
      setState("killswitchFailed", false);
      // only for the log line — connecting to an unknown destination is a service-wide no-op
      const selected = state.availableDestinations.find(
        (d) => d.id === targetId,
      );
      if (selected) {
        const name = destinationLabel(selected);
        const short = shortAddress(selected.address);
        log(`Connecting to ${name} - ${short}`);
      }

      destinationMode?.applyUserInput({
        type: "connectIssued",
        id: targetId,
        auto,
      });
      try {
        const response = await VPNService.connect(targetId);
        if (response.type === "other_vpn_active") {
          const interfaces = response.interfaces.join(", ");
          log(`Connect refused, another VPN is active on ${interfaces}`);
        }
        if (response.type === "killswitch_failed") {
          logWarn(
            `Connect refused, killswitch not applied: ${response.reason}`,
          );
          setState("killswitchFailed", true);
        }
        if (response.type === "unable_to_connect") {
          const reason = formatRouteHealthPhase(response.route_health, null);
          const name = selected ? destinationLabel(selected) : targetId;
          logWarn(`Connect refused for ${name}: ${reason}`);
          setState("error", `Cannot connect to ${name}: ${reason}`);
        }
        setState("stateNotSaved", null);
      } catch (error) {
        setState("isLoading", false);
        if (error instanceof StateNotSavedError) {
          logWarn("Connect applied but not saved");
          setState("stateNotSaved", "connection");
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logError(message);
        setState("error", message);
        return;
      }
      setState("isLoading", false);
    },

    disconnect: async () => {
      setState("isLoading", true);
      try {
        await VPNService.disconnect();
        setState("stateNotSaved", null);
      } catch (error) {
        if (error instanceof StateNotSavedError) {
          logWarn("Disconnect applied but not saved");
          setState("stateNotSaved", "connection");
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logError(message);
        setState("error", message);
      } finally {
        setState("isLoading", false);
      }
    },

    setBootstrapMode: async (on: boolean) => {
      // Overlapping requests could finish out of order; the switch keeps showing the service's mode.
      if (modeRequestInFlight) return;
      modeRequestInFlight = true;
      const mode: Mode = on ? "bootstrap" : "normal";
      let response: SetModeResponse | null = null;
      let notSaved = false;
      try {
        response = await VPNService.setMode(on);
        log(`Mode ${mode} requested: ${response}`);
        setState("stateNotSaved", null);
      } catch (error) {
        if (error instanceof StateNotSavedError) {
          logWarn(`Mode ${mode} applied but not saved`);
          setState("stateNotSaved", "mode");
          notSaved = true;
        } else {
          const message = error instanceof Error
            ? error.message
            : String(error);
          logError(message);
          setState("error", message);
        }
      }
      // The setting follows only a mode the service runs; an unsaved switch still ran.
      const modeApplied = response === "switching" ||
        response === "unchanged" || notSaved;
      try {
        if (modeApplied) {
          await settingsActions.setBootstrapMode(on);
        }
      } finally {
        modeRequestInFlight = false;
      }
    },

    setKillswitch: async (change: Partial<KillswitchSettings>) => {
      // An older answer landing after a newer one would show stale switches.
      if (killswitchRequestInFlight) return;
      killswitchRequestInFlight = true;
      setState("killswitchNotSaved", null);
      try {
        const response = await VPNService.setKillswitch(change);
        // Status reports the unreadable state, which words both rows.
        if (response.type === "state_unreadable") {
          logWarn("Killswitch change refused: saved state unreadable");
          return;
        }
        log(`Killswitch settings now ${JSON.stringify(response.settings)}`);
        setState("killswitch", "settings", reconcile(response.settings));
      } catch (error) {
        if (error instanceof StateNotSavedError) {
          logWarn("Killswitch change not saved; settings unchanged");
          const [setting] = Object.keys(change) as (keyof KillswitchSettings)[];
          setState("killswitchNotSaved", setting ?? null);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logError(message);
        setState("error", message);
      } finally {
        killswitchRequestInFlight = false;
      }
    },

    destinationListOpened: () => {
      hovered = null;
      destinationMode?.applyUserInput({ type: "listOpened" });
      VPNService.setStatusPollFast(true).catch((error) => logWarn(`${error}`));
      if (pendingModeAppState) runQuickProbes(pendingModeAppState);
    },
    destinationListClosed: (picked: string | null) => {
      destinationMode?.applyUserInput({ type: "listClosed", picked });
      VPNService.setStatusPollFast(false).catch((error) => logWarn(`${error}`));
      quickProbes = IDLE_SCHEDULE;
      hovered = null;
    },
    exitHovered: (id: string | null) => {
      hovered = id;
      runHoverQuickProbe(pendingModeAppState);
    },
    // Closes the list like destinationListClosed; the last status lets auto choose now, not at the next poll.
    autoResumed: () => {
      destinationMode?.applyUserInput({
        type: "autoResumed",
        status: pendingModeAppState ?? null,
      });
      VPNService.setStatusPollFast(false).catch((error) => logWarn(`${error}`));
      quickProbes = IDLE_SCHEDULE;
    },
    // The cost view holds auto off the card it shows, like the list does.
    exitCostOpened: (switchTo: string | null) => {
      destinationMode?.applyUserInput({ type: "confirmOpened" });
      switchPreview = switchTo;
      syncProbe(pendingModeAppState);
    },
    exitCostClosed: () => {
      destinationMode?.applyUserInput({ type: "confirmClosed" });
      switchPreview = null;
      syncProbe(pendingModeAppState);
    },
    refreshToolkit,
  } as const;

  // Re-probe whenever the daemon reports its package: a completed install
  // restarts the daemon, and that is the moment the version file has moved.
  createEffect(() => {
    if (!state.serviceInfo?.package_version) return;
    void refreshToolkit();
  });

  // The toolkit's reading of the version file wins; the daemon read the same
  // file and covers installs without the toolkit.
  createEffect((previous: string | undefined) => {
    const fromToolkit = state.toolkit.packageVersion;
    const resolved = fromToolkit ?? state.serviceInfo?.package_version ?? null;
    setState("packageVersion", resolved);
    // Everything update-facing keys off this, so a shared log must name it and
    // say which source won.
    const line = resolved
      ? `Package version ${resolved} (from ${
        fromToolkit ? "toolkit" : "daemon"
      })`
      : "Package version unknown: neither toolkit nor daemon reported one";
    if (line !== previous) logInfo(line);
    return line;
  });

  // Keep the persisted channel preference and install marker in step with the
  // installed package.
  createEffect(() => {
    if (!settingsActions.hydrated()) return; // avoid clobbering stored prefs with defaults
    const pkg = state.packageVersion;
    if (!pkg) return;
    const channel = resolveChannelResync({
      packageVersion: pkg,
      channel: settings.channel,
    });
    if (pkg === settings.installedVersion && !channel) return;
    void settingsActions.syncInstalledVersion(pkg, channel);
  });

  createEffect(() => {
    const d = resolveUpdateDecision({
      outcome: settings.lastCheckOutcome,
      packageVersion: state.packageVersion,
      dismissedVersion: settings.dismissedUpdateVersion,
    });
    setState("availableVersion", d.release?.version ?? null);
    setState("isUpdateAvailable", d.isUpdateAvailable);
    setState(
      "endOfLife",
      resolveEndOfLife({
        outcome: settings.lastCheckOutcome,
        endOfLife: settings.lastEndOfLife,
        packageVersion: state.packageVersion,
      }),
    );
  });

  return [state, actions] as const;
}

const appStore = createRoot(() => createAppStore());

export function useAppStore(): AppStoreTuple {
  return appStore;
}

function isServiceNotRunning(event: StatusEvent): boolean {
  const payload = event.payload;
  return "Err" in payload && payload.Err === SERVICE_NOT_RUNNING_ERROR;
}

function isInUseByOtherUser(event: StatusEvent): boolean {
  const payload = event.payload;
  return "Err" in payload && payload.Err === IN_USE_BY_OTHER_USER_ERROR;
}

function incomingStatusEvent(event: StatusEvent): StatusResponse | void {
  const rawRes = event.payload;
  if ("Ok" in rawRes) {
    if (rawRes.Ok === null) {
      return;
    }
    const res = StatusResponseSchema.safeParse(rawRes.Ok);
    if (res.success) {
      return res.data;
    } else {
      const issues = res.error.issues
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ");
      throw new Error(`Invalid status response: ${issues}`);
    }
  } else {
    // the caller routes this through criticalError, which logs it
    throw new Error(rawRes.Err);
  }
}
