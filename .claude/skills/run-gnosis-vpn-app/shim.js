// Browser-only Tauri shim, injected before /src/index.tsx by driver.ts. Answers the app's
// invoke() calls from globalThis.__GVPN_FIXTURE__ so the UI runs without the Rust backend.
(() => {
  const fixture = globalThis.__GVPN_FIXTURE__ ?? {};
  const label = fixture.windowLabel ?? "main";

  // A 0 timestamp means "now": results older than 5 min read as never measured, so a static one would rot.
  const stampNow = (node, now) => {
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      const isZeroStamp = (key === "checked_at" || key === "walked_at") &&
        value === 0;
      if (isZeroStamp) node[key] = now;
      else stampNow(value, now);
    }
  };
  stampNow(fixture, Date.now());
  // Root refuses settings changes only while its Status reports the unreadable state.
  if (fixture.setKillswitchStateUnreadable) {
    fixture.cached_state.status.Ok.killswitch.policy = {
      type: "blocked",
      reason: { type: "state_unreadable" },
    };
  }
  let cbId = 0;
  const callbacks = new Map(); // transformCallback id -> fn
  const eventListeners = new Map(); // event name -> Set<handler id>

  // Settings are rust-owned in the real app. Seeded from fixture.settings over the defaults;
  // update_settings merges the patch and broadcasts, mirroring src-tauri/src/settings.rs.
  const settings = {
    preferredLocation: null,
    connectOnStartup: false,
    startMinimized: false,
    updateCheck: true,
    exitNodeSortOrder: "best",
    lastCheckedAt: null,
    lastCheckOutcome: null,
    lastEndOfLife: null,
    channel: null,
    dismissedUpdateVersion: null,
    installedVersion: null,
    showDetailedMetrics: false,
    showExitCost: true,
    advancedView: false,
    bootstrapMode: false,
    theme: "auto",
    ...(fixture.settings ?? {}),
  };

  // Rust holds the tray's Settings target until take_settings_target, so settings:open does too.
  let pendingSettingsTarget = null;

  const fireEvent = (event, payload) => {
    if (event === "settings:open") pendingSettingsTarget = payload;
    for (const id of eventListeners.get(event) ?? []) {
      callbacks.get(id)?.({ event, id, payload });
    }
  };

  // On-demand event firing for driver `eval` steps (mount time varies, timers can't be trusted)
  globalThis.__GVPN_FIRE_EVENT__ = fireEvent;

  // Every URL the app asked the system to open, newest last.
  const openedUrls = [];
  globalThis.__GVPN_OPENED_URLS__ = openedUrls;

  // Replays fixture.statusScript steps as "status" events ({Ok: StatusResponse} payloads); delays must exceed mount time so listeners exist
  for (const step of fixture.statusScript ?? []) {
    setTimeout(() => fireEvent("status", step.status), step.delay);
  }

  // update flow (macOS): download_update and install_update replay fixture.downloadScript /
  // installScript or these defaults as update-install-status events, each a
  // {status, downloaded} snapshot as the Rust commands broadcast them.
  const offeredVersion = () =>
    settings.lastCheckOutcome?.release?.version ?? "9.9.9";
  const defaultDownloadScript = () => [
    { delay: 100, status: { kind: "Downloading" } },
    { delay: 600, status: { kind: "Downloading", percent: 34 } },
    { delay: 1100, status: { kind: "Downloading", percent: 78 } },
    {
      delay: 1600,
      status: { kind: "Downloaded", version: offeredVersion() },
    },
  ];
  const defaultInstallScript = () => [
    { delay: 100, status: { kind: "Installing" } },
    {
      delay: 2000,
      status: { kind: "Completed", new_version: offeredVersion() },
    },
  ];
  // Rust drops the download when the install refused the file; a step's own `downloaded` says so here.
  const installSnapshot = fixture.installStatus ??
    { status: null, downloaded: null };
  const replayUpdaterRun = (script) => {
    for (const step of script) {
      setTimeout(() => {
        installSnapshot.status = step.status;
        if ("downloaded" in step) installSnapshot.downloaded = step.downloaded;
        else if (step.status.kind === "Downloaded") {
          installSnapshot.downloaded = step.status.version;
        } else if (step.status.kind === "Completed") {
          installSnapshot.downloaded = null;
        }
        fireEvent("update-install-status", { ...installSnapshot });
      }, step.delay);
    }
    return null;
  };

  // traffic_frame cycles through fixture.traffic.frames so a multi-frame fixture animates the globe.
  const traffic = fixture.traffic ?? {};
  let trafficFrameIndex = 0;
  const trafficInterface = (traffic.interfaces ?? [])[0] ?? null;

  // Every probe/quick_probe/unprobe issued, in order, for `eval` steps to assert on.
  const probes = [];
  globalThis.__GVPN_PROBES__ = probes;

  const findDestination = (id) =>
    fixture.cached_state?.status?.Ok?.destinations?.find((ds) =>
      ds.destination.id === id
    )?.destination ?? null;

  const handlers = {
    traffic_interfaces: () => traffic.interfaces ?? [],
    traffic_start: () => ({
      active: true,
      interface: trafficInterface?.name ?? null,
      error: null,
      ended: null,
    }),
    traffic_frame: () => {
      const frames = traffic.frames ?? [];
      if (frames.length === 0) {
        return Promise.reject(
          new Error("tauri-shim: fixture.traffic.frames is empty"),
        );
      }
      const frame = frames[Math.min(trafficFrameIndex, frames.length - 1)];
      if (traffic.loop) {
        trafficFrameIndex = (trafficFrameIndex + 1) % frames.length;
      } else trafficFrameIndex += 1;
      return frame;
    },
    traffic_stop: () => null,
    // The window resize itself is the real app's; pass --size 820x612 to see the pane.
    traffic_pane: () => null,
    get_cached_state: () => fixture.cached_state,
    get_log_uploader_website_url: () =>
      fixture.logUploaderWebsiteUrl ?? "https://logs.vpn.gnosis.eth.limo/",
    get_platform: () => fixture.platform ?? "linux",
    get_system_info: () => ({
      os: fixture.platform ?? "linux",
      arch: fixture.arch ?? "x86_64",
      distribution: "osDistribution" in fixture
        ? fixture.osDistribution
        : "Ubuntu 24.04.3 LTS",
    }),
    get_render_profile: () =>
      fixture.renderProfile ?? { softwareRendering: false, cpuCores: 8 },
    get_install_status: () => ({ ...installSnapshot }),
    take_settings_target: () => {
      const target = pendingSettingsTarget;
      pendingSettingsTarget = null;
      return target;
    },
    // The "service not running" screen's content; fixture.serviceNotRunningInfo overrides any key.
    get_service_not_running_info: () => {
      const platform = fixture.platform ?? "linux";
      const macos = platform === "macos";
      return {
        platform,
        migrate_log_paths: macos
          ? ["/Library/Logs/GnosisVPN/installer/migrate.log"]
          : ["/var/log/gnosisvpn/migrate.log"],
        start_command: macos
          ? "sudo launchctl enable system/com.gnosisvpn.gnosisvpnclient && sudo launchctl bootstrap system /Library/LaunchDaemons/com.gnosisvpn.gnosisvpnclient.plist"
          : "sudo systemctl enable --now gnosisvpn",
        migration_pending: false,
        migrate_commands: null,
        switch_pending: false,
        switch_from: [],
        switch_commands: [],
        upload_log_command: "sudo gnosis_vpn-migrate upload-log",
        can_start_from_app: macos,
        ...(fixture.serviceNotRunningInfo ?? {}),
      };
    },
    // Resolves unless fixture.startServiceError is set, which is the rejection text.
    start_service: () =>
      fixture.startServiceError
        ? Promise.reject(fixture.startServiceError)
        : null,
    get_toolkit_version: () => {
      if (fixture.toolkitVersion === null) {
        return Promise.reject("ToolkitMissing");
      }
      if (fixture.toolkitStatus === "tooOld") {
        return Promise.reject("ToolkitTooOld");
      }
      if (fixture.toolkitStatus === "failed") {
        return Promise.reject(fixture.toolkitError ?? "ToolkitTimedOut");
      }
      return {
        version: fixture.toolkitVersion ?? "0.4.0",
        // `in`, not `??`: an explicit null is the toolkit finding no version
        // file, which only the daemon fallback should fill when the key is absent.
        package_version: "packageVersion" in fixture
          ? fixture.packageVersion
          : fixture.cached_state?.service_info?.package_version ?? null,
      };
    },
    download_update: () =>
      replayUpdaterRun(fixture.downloadScript ?? defaultDownloadScript()),
    install_update: () =>
      replayUpdaterRun(fixture.installScript ?? defaultInstallScript()),
    // Resolves after checkUpdateDelayMs with fixture.checkUpdateResult ({channel, outcome,
    // manifest}), else an UpToDate wrapper; checkUpdateError (e.g. "VpnNotConnected") rejects.
    check_update: () =>
      new Promise((resolve, reject) =>
        setTimeout(() => {
          if (fixture.checkUpdateError) return reject(fixture.checkUpdateError);
          if (fixture.checkUpdateResult) {
            return resolve(fixture.checkUpdateResult);
          }
          const manifest = fixture.checkUpdateManifest ?? null;
          const current = fixture.packageVersion ??
            fixture.cached_state?.service_info?.package_version ?? "0.0.0";
          resolve({
            channel: settings.channel ?? "stable",
            outcome: { kind: "UpToDate", current },
            manifest,
          });
        }, fixture.checkUpdateDelayMs ?? 2000)
      ),
    // Probing has no backend here: answer as the daemon would, record the call, and let statusScript carry results.
    probe: ({ id }) => {
      probes.push({ command: "probe", id });
      const destination = findDestination(id);
      return destination
        ? { type: "probing", destination }
        : { type: "destination_not_found" };
    },
    quick_probe: ({ id }) => {
      probes.push({ command: "quick_probe", id });
      const destination = findDestination(id);
      return destination
        ? { type: "checking", destination }
        : { type: "destination_not_found" };
    },
    unprobe: () => {
      probes.push({ command: "unprobe" });
      return { type: "not_probing" };
    },
    // Applies the given settings to the fixture's status, as the service would persist them.
    set_killswitch: ({ lockdown, lanLockdown }) => {
      if (fixture.setKillswitchStateUnreadable) {
        return { type: "state_unreadable" };
      }
      if (fixture.stateNotSaved) return Promise.reject("state_not_saved");
      const ks = fixture.cached_state.status.Ok.killswitch.settings;
      if (lockdown !== null) ks.lockdown = lockdown;
      if (lanLockdown !== null) ks.lan_lockdown = lanLockdown;
      return { type: "applied", settings: { ...ks } };
    },
    // Only root's unsaved-state error is faked; without `stateNotSaved` these stay unhandled.
    connect: () => answerStateNotSaved("connect"),
    disconnect: () => answerStateNotSaved("disconnect"),
    set_mode: () => answerStateNotSaved("set_mode"),
    set_status_poll_fast: () => null,
    log_from_frontend: () => null,
    export_logs: (args) => args?.destPath ?? "/tmp/gnosis_vpn-export.log.zst",
    get_settings: () => ({ ...settings }),
    update_settings: ({ patch }) => {
      Object.assign(settings, patch);
      const snapshot = { ...settings };
      fireEvent("settings-changed", snapshot);
      return snapshot;
    },
    "plugin:event|listen": ({ event, handler }) => {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set());
      eventListeners.get(event).add(handler);
      return handler;
    },
    "plugin:event|unlisten": ({ event, eventId }) => {
      eventListeners.get(event)?.delete(eventId);
      return null;
    },
    "plugin:event|emit": () => null,
    "plugin:window|is_visible": () => true,
    "plugin:app|version": () => fixture.appVersion ?? "0.0.0-fixture",
    "plugin:path|resolve_directory": () => "/home/user/Downloads",
    "plugin:path|join": ({ paths }) => paths.join("/"),
    // Resolves with fixture.exportLogsDest (null = canceled), else the suggested path.
    "plugin:dialog|save": ({ options }) =>
      fixture.exportLogsDest === undefined
        ? options?.defaultPath ?? null
        : fixture.exportLogsDest,
    // Recorded rather than opened, so an `eval` step can assert the target.
    "plugin:opener|open_url": (args) => {
      openedUrls.push(args?.url);
      return null;
    },
  };

  // unlisten() consults this before invoking plugin:event|unlisten
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };

  function answerStateNotSaved(cmd) {
    if (fixture.stateNotSaved) return Promise.reject("state_not_saved");
    console.warn("[tauri-shim] unhandled invoke:", cmd);
    return Promise.reject(new Error(`tauri-shim: unhandled command ${cmd}`));
  }

  globalThis.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label },
      currentWebview: { label, windowLabel: label },
    },
    invoke: (cmd, args) => {
      const handler = handlers[cmd];
      if (handler) return Promise.resolve(handler(args));
      console.warn("[tauri-shim] unhandled invoke:", cmd, args);
      return Promise.reject(new Error(`tauri-shim: unhandled command ${cmd}`));
    },
    transformCallback: (fn) => {
      const id = ++cbId;
      callbacks.set(id, fn);
      return id;
    },
  };

  // Override the host OS theme so matchMedia follows the fixture.
  const wantDark = (fixture.theme ?? "dark") === "dark";
  const origMatchMedia = globalThis.matchMedia.bind(globalThis);
  globalThis.matchMedia = (query) => {
    const asksDark = query.includes("dark");
    const asksLight = query.includes("light");
    // Anything not about the color scheme is none of our business.
    if (!asksDark && !asksLight) return origMatchMedia(query);
    return {
      matches: asksDark ? wantDark : !wantDark,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    };
  };
})();
