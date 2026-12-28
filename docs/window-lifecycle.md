# Window and tray lifecycle — specification

What the main window, the tray item and the process do for each user action on
macOS and Linux. Every row is a test step. When the app disagrees with this
document, the app has a bug. When a platform disagrees, fix this document first.

Out of scope: Windows.

## Terms

| term          | meaning                                                          |
| ------------- | ---------------------------------------------------------------- |
| **hidden**    | window hidden to the tray; macOS policy Accessory (no Dock icon) |
| **focused**   | window shown and key                                             |
| **unfocused** | window shown, another app in front                               |
| **minimized** | window in the Dock / taskbar                                     |
| **live**      | Status is connected, connecting or reconnecting                  |
| **show**      | macOS policy Regular, unminimize, show, focus                    |
| **quit path** | `disconnect`, `unprobe`, `stop_client`, exit                     |
| **tray host** | a StatusNotifierItem host on the session bus (Linux)             |

## Rules

1. **The launcher always brings the window back.** Any launcher route shows the
   window from any state. The tray is a convenience and is never the only way
   back, because the OS may hide it or not offer one [M3, L3].
2. **Quit is an explicit stop.** Every quit the user starts runs the quit path,
   which ends the VPN. This keeps "never auto-disconnect" intact because
   quitting is a user action. While live, the quit control says "Disconnect and
   Quit". Session end (logout, shutdown) runs the quit path without asking [P3].
3. **No code, no change.** A crash, Force Quit or SIGKILL leaves the VPN and the
   killswitch as they were. While disconnected, the service's keep-alive stops
   the worker; while live, the tunnel stays up. The next start re-attaches and
   replaces the old probe.
4. **One show path.** Every route that shows the window (reopen, second
   instance, tray, Settings, Live traffic) does **show**.
5. **Quit stays reachable.** Without a tray item, a visible quit control still
   exists.
6. **An in-app quit installs a downloaded update.** A quit from the tray menu,
   the app menu or the window ends by installing an update the app has
   downloaded (macOS: the administrator dialog, after the quit path), and the
   pkg does not reopen the app; the updater's window says so while it installs.
   A quit the app cannot tell from a session end (Dock menu, logout, shutdown,
   SIGTERM) never installs: it stays free of dialogs, and the pkg's own
   preinstall sends SIGTERM.

## macOS

States: H hidden · F focused · U unfocused · M minimized.

| #   | Action                                                                       | From       | Expected                                 | Source             |
| --- | ---------------------------------------------------------------------------- | ---------- | ---------------------------------------- | ------------------ |
| M1  | Cold launch                                                                  | –          | window shown, Regular, tray item present | –                  |
| M2  | Cold launch, Start minimized                                                 | –          | hidden, Accessory, tray item present     | [M2]               |
| M3  | Close button                                                                 | F, U       | hidden, Accessory, process keeps running | [M5], [W1]         |
| M4  | Cmd-W                                                                        | F          | same as M3                               | [M5]               |
| M5  | Minimize                                                                     | F, U       | minimized, Regular, Dock icon stays      | [M2]               |
| M6  | Dock / Finder / Launchpad / Spotlight / `open -a`                            | H, M, F, U | show                                     | [M1], [T1]         |
| M7  | `open -n` (second process)                                                   | H, M, F, U | show; second process exits               | [T3]               |
| M8  | Tray left-click                                                              | H, U, M    | show                                     | –                  |
| M9  | Tray left-click                                                              | F          | hidden, Accessory                        | –                  |
| M10 | Tray right-click                                                             | any        | tray menu opens                          | [T4]               |
| M11 | Menu: Show                                                                   | any        | same as M8/M9                            | –                  |
| M12 | Menu: Settings / Usage / Check update                                        | any        | show, on that Settings page              | –                  |
| M13 | Menu: Live traffic                                                           | any        | show, traffic pane open                  | –                  |
| M14 | Menu: Quit                                                                   | any        | quit path, then rule 6                   | rule 2, rule 6     |
| M15 | App menu Quit / Cmd-Q                                                        | any        | quit path, then rule 6                   | rule 2, rule 6     |
| M16 | Tray and app menu Quit labels                                                | live       | "Disconnect and Quit"                    | rule 2, [P1], [P3] |
| M17 | Logout / shutdown                                                            | any        | quit path, no dialog                     | [M4], [P3]         |
| M18 | Force Quit / `kill -9`                                                       | any        | rule 3                                   | rule 3             |
| M19 | Tray item hidden (notch overflow, "Allow in the Menu Bar" off, Cmd-drag out) | H          | window back via M6                       | [M3], [M6]         |
| M20 | Dock menu Quit                                                               | any        | quit path, no install                    | [M4], rule 6       |

Notes:

- **M6.** AppKit asks `applicationShouldHandleReopen` [M1]. tao answers it with
  `has_visible_windows`, so with the window hidden AppKit does nothing; the app
  shows the window from `RunEvent::Reopen` [T1]. The single-instance plugin
  never sees a reopen, because no new process starts [T3].
- **M17, M20.** The default menu's Quit, the Dock menu and logout all send
  `terminate:`. tao has no `applicationShouldTerminate:`, so only
  `RunEvent::Exit` runs [T2]. The quit path therefore lives in the Exit handler.
  The M16 label needs a custom app-menu Quit item.
- **M14, M15.** These reach the app's own menu handlers before the Exit handler,
  which is what lets them ask for the install of rule 6. The install starts
  last, so the administrator dialog appears once the VPN is down, and it
  outlives the process.

## Linux

The app runs as X11 (`GDK_BACKEND=x11`), so it runs under XWayland on Wayland
sessions. The tray is libappindicator via tray-icon, which emits no click events
on Linux [T4].

| #   | Action                                                     | From       | Expected                             | Source                       |
| --- | ---------------------------------------------------------- | ---------- | ------------------------------------ | ---------------------------- |
| L1  | Cold launch                                                | –          | show, tray item present              | –                            |
| L2  | Cold launch, Start minimized, tray host                    | –          | hidden, tray item present            | –                            |
| L3  | Cold launch, Start minimized, no tray host                 | –          | show (Start minimized ignored)       | [L1], [P2]                   |
| L4  | Close button / Alt+F4 / Ctrl+W                             | F, U       | hidden, process keeps running        | [G1], [P2]                   |
| L5  | Minimize                                                   | F, U       | minimized in taskbar/dash            | –                            |
| L6  | Launcher (app grid / dash / taskbar) or running the binary | H, M, F, U | show, focused; second process exits  | [T3], [P1], [P2], [L6], [L7] |
| L7  | Tray left-click                                            | any        | tray menu opens                      | [T4], [L2], [L3], [L4]       |
| L8  | Tray right-click                                           | any        | tray menu opens                      | [L1], [L4]                   |
| L9  | Menu: Show, Settings, Usage, Live traffic, Check update    | any        | as M11–M13                           | –                            |
| L10 | Menu: Quit                                                 | any        | quit path; label as M16              | rule 2                       |
| L11 | Ctrl+Q                                                     | F          | quit path                            | [G1]                         |
| L12 | No tray host                                               | any        | a visible quit control in the window | rule 5, [P2]                 |
| L13 | Logout / SIGTERM                                           | any        | quit path, no dialog                 | [L5], rule 2                 |
| L14 | SIGKILL                                                    | any        | rule 3                               | rule 3                       |

Notes:

- **L6 focus.** A launcher hands the new process an activation token
  (`XDG_ACTIVATION_TOKEN` / `DESKTOP_STARTUP_ID`) [L6]. The running instance
  needs that token to get focus past focus-stealing prevention [L7]; the
  single-instance plugin forwards only argv and cwd [T3].
- **L7.** KDE sends `Activate` on left click; libappindicator before ayatana
  0.6.0 answers with an error, so KDE shows the menu [L2], [L4]. GNOME's
  extension opens the menu on a single click [L3]. A left-click toggle exists
  only on macOS.
- **L13.** Neither tauri nor tao handles SIGTERM, so the app installs its own
  handler that runs the Exit handler.

## Events and status hydration

**Targeting.** In Tauri v2 a listener registered for target Any receives every
emit, `emit_to`-targeted ones included, and the module-level `listen()` from
`@tauri-apps/api/event` registers for Any. Keeping an event to one window takes
both halves:

- emit with `emit_to("<label>", …)` (Rust) or `emitTo` (JS). `WebviewWindow`'s
  own `emit()` is a broadcast despite the handle.
- listen with `getCurrentWebviewWindow().listen(…)`.

Window-scoped today: `settings:open`, `traffic:open`, `traffic:closed`, all sent
to `main`. Broadcast on purpose, because every listener wants them: `status`,
`balance`, `service_info`, `settings-changed`, `os-theme-changed` and the update
install status.

**Hydration.** A webview that loads late has missed every earlier emit, so it
starts from `get_cached_state` and then follows the events. That only works if
the cache holds whatever the event carried:

- every `status` emit goes through `publish_status` in
  `src-tauri/src/commands.rs`, which writes `AppStateCache` and then emits;
  never `app.emit("status", …)` directly.
- `balance` and `service_info` land in the same cache.
- the balance cache starts from `last_balance.json`
  (`src-tauri/src/last_balance.rs`), the last balance the daemon reported, and
  the balance poll sends it while the daemon has none: a fresh worker withholds
  its balance for about 10 s. Its funding levels are not kept; the status
  payload carries live ones.
- `settings:open` is held in `PendingSettings` as well and taken once through
  `take_settings_target`, for a webview that has no listener yet.

## Sources

- **[M1]** `applicationShouldHandleReopen(_:hasVisibleWindows:)`: "sent whenever
  the Finder reactivates an already running application because someone
  double-clicked it again or used the dock"; "If you return false, then
  NSApplication will do nothing"; minimized windows count as visible.
  https://developer.apple.com/documentation/appkit/nsapplicationdelegate/applicationshouldhandlereopen(_:hasvisiblewindows:)
- **[M2]** `NSApplication.ActivationPolicy`: `.accessory` "doesn't appear in the
  Dock and doesn't have a menu bar".
  https://developer.apple.com/documentation/appkit/nsapplication/activationpolicy-swift.enum
- **[M3]** HIG, The menu bar: "Avoid relying on the presence of menu bar extras.
  The system hides and shows menu bar extras regularly"; "Let people — not your
  app — decide whether to put your menu bar extra in the menu bar."
  https://developer.apple.com/design/human-interface-guidelines/the-menu-bar
- **[M4]** `applicationShouldTerminate(_:)` / `terminate(_:)`;
  `NSWorkspace.willPowerOffNotification` "when the user requests a logout or
  powers off".
  https://developer.apple.com/documentation/appkit/nsapplicationdelegate/applicationshouldterminate(_:)
  ·
  https://developer.apple.com/documentation/appkit/nsworkspace/willpoweroffnotification
- **[M5]** `applicationShouldTerminateAfterLastWindowClosed(_:)`: returning
  false keeps the app running.
  https://developer.apple.com/documentation/appkit/nsapplicationdelegate/applicationshouldterminateafterlastwindowclosed(_:)
- **[M6]** Menu Bar settings, "Allow in the Menu Bar" per app; notch:
  https://support.apple.com/guide/mac-help/change-menu-bar-settings-mchlad96d366/mac
  · https://support.apple.com/en-us/102125
- **[T1]** Tauri `RunEvent::Reopen` (macOS only):
  https://github.com/tauri-apps/tauri/blob/tauri-v2.11.5/crates/tauri/src/app.rs#L275-L282
  ; tao returns `has_visible_windows` to AppKit:
  https://github.com/tauri-apps/tao/blob/tao-v0.35.3/src/platform_impl/macos/app_delegate.rs#L206-L215
- **[T2]** Cmd-Q path: muda Quit → `terminate:`
  (https://github.com/tauri-apps/muda/blob/muda-v0.19.3/src/platform_impl/macos/mod.rs#L994);
  tao registers only `applicationWillTerminate` → `RunEvent::Exit`
  (https://github.com/tauri-apps/tao/blob/tao-v0.35.3/src/platform_impl/macos/app_delegate.rs#L131-L135,
  https://github.com/tauri-apps/tauri/blob/tauri-v2.11.5/crates/tauri-runtime-wry/src/lib.rs#L4185-L4187).
- **[T3]** tauri-plugin-single-instance 2.4.3: macOS Unix socket, the callback
  runs only when a new process connects
  (https://github.com/tauri-apps/plugins-workspace/blob/single-instance-v2.4.3/plugins/single-instance/src/platform_impl/macos.rs#L20-L36);
  Linux D-Bus `org.SingleInstance.DBus`
  (https://github.com/tauri-apps/plugins-workspace/blob/single-instance-v2.4.3/plugins/single-instance/src/platform_impl/linux.rs#L56-L80).
- **[T4]** tray-icon 0.24.2 `TrayIconEvent`: "Linux: Unsupported. The event is
  not emmited even though the icon is shown and will still show a context menu
  on right click."
  https://github.com/tauri-apps/tray-icon/blob/tray-icon-v0.24.2/src/lib.rs#L546-L550
- **[L1]** StatusNotifierItem / Watcher: Activate = left click, ContextMenu =
  right, SecondaryActivate = middle; with no host registered, items "should fall
  back using the Freedesktop System tray specification".
  https://www.freedesktop.org/wiki/Specifications/StatusNotifierItem/StatusNotifierItem/
  ·
  https://www.freedesktop.org/wiki/Specifications/StatusNotifierItem/StatusNotifierWatcher/
- **[L2]** libayatana-appindicator: left-click activate added in 0.6.0; "No
  handler connected — return error so the panel falls back to showing the
  context menu".
  https://github.com/AyatanaIndicators/libayatana-appindicator/blob/02d827a58bdd4f6f103140a6ce2bae8618ae59d9/src/app-indicator.c#L1397-L1403
- **[L3]** GNOME: no status icons by default since 3.26
  (https://blogs.gnome.org/aday/2017/08/31/status-icons-and-gnome/);
  AppIndicator extension: menu on click, `Activate` only on double click
  (https://github.com/ubuntu/gnome-shell-extension-appindicator/blob/fbc758a467d816ad5d6e9a81148ee7b6b7ba1287/README.md);
  shipped by Ubuntu (https://packages.ubuntu.com/noble/ubuntu-desktop), not by
  Fedora Workstation (https://pagure.io/fedora-workstation/issue/246).
- **[L4]** KDE Plasma tray: left click → `Activate`, or the menu on error;
  Passive items are hidden.
  https://github.com/KDE/plasma-workspace/blob/2ed335b56c6b4893470f2db0f8c73e4e7203c269/applets/systemtray/systemtray.cpp#L515-L518
- **[L5]** systemd: session scope stopped with "SIGTERM", then SIGKILL after
  `TimeoutStopSec=` (`KillUserProcesses=` default yes).
  https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html ·
  https://www.freedesktop.org/software/systemd/man/latest/logind.conf.html
- **[L6]** Desktop Entry spec: `DBusActivatable`, `org.freedesktop.Application`
  with `activation-token` in platform_data; `SingleMainWindow`.
  https://specifications.freedesktop.org/desktop-entry-spec/latest/dbus.html ·
  https://specifications.freedesktop.org/desktop-entry-spec/latest/recognized-keys.html
- **[L7]** Focus-stealing prevention: xdg-activation-v1 tokens may be ignored
  (https://wayland.app/protocols/xdg-activation-v1); Mutter ignores a
  `_NET_ACTIVE_WINDOW` older than the last user time and demands attention
  (https://gitlab.gnome.org/GNOME/mutter/-/blob/fda760cace8a8bbca4ee9e0b267d406f8a7184fe/src/core/window.c#L3982-L3991),
  shown as "is ready"
  (https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/43f2d828db60bebd649eff939ef3f1b516b7aab8/js/ui/windowAttentionHandler.js#L18).
- **[G1]** GNOME HIG shortcuts: Ctrl+W "Closes the current tab or window.",
  Ctrl+Q "Closes the app, including all its windows."
  https://developer.gnome.org/hig/reference/keyboard.html
- **[W1]** WireGuard macOS: last window closed → Accessory, keeps running.
  https://github.com/WireGuard/wireguard-apple/blob/2fec12a6e1f6e3460b6ee483aa00ad29cddadab1/Sources/WireGuardApp/UI/macOS/AppDelegate.swift#L147-L182
- **[P1]** Mullvad: `second-instance` / `activate` show the window; "Disconnect
  & quit" in the tray.
  https://github.com/mullvad/mullvadvpn-app/blob/eb401383393525b46ca73bd1981d20f4160401a3/desktop/packages/mullvad-vpn/src/main/index.ts#L277-L296
- **[P2]** Proton VPN Linux: no `StatusNotifierWatcher` → no tray, close quits;
  GApplication `activate` → `present()`.
  https://github.com/ProtonVPN/proton-vpn-gtk-app/blob/7abaa305f0bd8f98778b46281edd7d792521d3c1/proton/vpn/app/gtk/widgets/main/tray_indicator.py#L44-L75
  ·
  https://github.com/ProtonVPN/proton-vpn-gtk-app/blob/7abaa305f0bd8f98778b46281edd7d792521d3c1/proton/vpn/app/gtk/app.py#L135-L153
- **[P3]** Proton VPN macOS: reopen opens the window; Cmd-Q while connected
  warns, then disconnects; logout disconnects without a dialog.
  https://github.com/ProtonVPN/ios-mac-app/blob/d851e0fd1bad01a103d65bf816f2acc99115ff35/apps/macos/ProtonVPN/Scenes/Common/Services/AppSessionManager.swift#L398-L432
  ·
  https://github.com/ProtonVPN/ios-mac-app/blob/d851e0fd1bad01a103d65bf816f2acc99115ff35/apps/macos/ProtonVPN/Scenes/Common/Services/NavigationService.swift#L412-L443
