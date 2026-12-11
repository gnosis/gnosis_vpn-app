# Window and tray lifecycle — specification

What the main window, the tray item and the process MUST do for each user action
on macOS and Linux. Every row is a test step. When the app disagrees with
**Expected**, the app has a bug. When a platform disagrees, fix this document
first.

Out of scope: Windows.

## Terms

| term          | meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| **hidden**    | window hidden to the tray; macOS policy Accessory (no Dock icon)                       |
| **focused**   | window shown and key                                                                   |
| **unfocused** | window shown, another app in front                                                     |
| **minimized** | window in the Dock / taskbar                                                           |
| **live**      | Status is connected, connecting or reconnecting                                        |
| **stop**      | `stop_client`: the service stops the worker, disarms the killswitch, clears the target |
| **quit path** | tray Quit today: `disconnect`, `unprobe`, then exit, whose handler calls `stop`        |

## Rules

1. **The launcher always brings the window back.** Any launcher route shows and
   focuses the window from any state. The tray is a convenience and is never the
   only way back, because the OS may hide it or not offer one [M3, L3].
2. **Quit is an explicit stop.** Every quit the user starts runs the quit path,
   which ends the VPN. This does not break "never auto-disconnect" because
   quitting is a user action. While live, the quit control MUST say so
   ("Disconnect and Quit"). Session end (logout, shutdown) runs the quit path
   without asking, like Proton VPN on macOS [P3].
3. **No code, no change.** A crash, Force Quit or SIGKILL leaves the VPN and the
   killswitch as they were. While disconnected, the service's 10 s keep-alive
   stops the worker; while live, the tunnel stays up. The next start
   re-attaches.
4. **One show path.** Every "show" route (reopen, second instance, tray,
   Settings, Live traffic) does the same thing: macOS Regular, unminimize, show,
   focus.
5. **Quit stays reachable.** Without a tray item, a visible quit control still
   exists.

## macOS

States: H hidden · F focused · U unfocused · M minimized. Measured: app 1.4.1,
Mac mini, macOS 26.6.2, disconnected (GNO-1580).

| #   | Action                                                                       | From       | Expected                                 | Current                                    | Source           |
| --- | ---------------------------------------------------------------------------- | ---------- | ---------------------------------------- | ------------------------------------------ | ---------------- |
| M1  | Cold launch                                                                  | –          | window shown, Regular, tray item present | ✅                                         | –                |
| M2  | Cold launch, Start minimized                                                 | –          | hidden, Accessory, tray item present     | ✅ code                                    | [M2]             |
| M3  | Close button                                                                 | F, U       | hidden, Accessory, process keeps running | ✅                                         | [M5], [W1]       |
| M4  | Cmd-W                                                                        | F          | same as M3                               | not measured                               | [M5]             |
| M5  | Minimize                                                                     | F, U       | minimized, Regular, Dock icon stays      | not measured                               | [M2]             |
| M6  | Dock / Finder / Launchpad / Spotlight / `open -a`                            | H          | **window shown + focused, Regular**      | ❌ Regular, window stays hidden (GNO-1580) | [M1], [T1]       |
| M7  | same launchers                                                               | M          | window restored + focused                | not measured                               | [M1]             |
| M8  | same launchers                                                               | F, U       | window focused                           | not measured                               | [M1]             |
| M9  | `open -n` (second process)                                                   | H, M, F, U | same as M6; second process exits         | ✅ H; M not measured                       | [T3]             |
| M10 | Tray left-click                                                              | H, U, M    | window shown + focused                   | ✅ H                                       | –                |
| M11 | Tray left-click                                                              | F          | hidden, Accessory                        | ✅                                         | –                |
| M12 | Tray right-click                                                             | any        | tray menu opens                          | ✅ code                                    | [T4]             |
| M13 | Menu: Show                                                                   | any        | same as M10/M11 (toggle)                 | ✅                                         | –                |
| M14 | Menu: Settings / Usage / Check update                                        | any        | window shown on that Settings page       | ✅                                         | –                |
| M15 | Menu: Live traffic                                                           | any        | window shown, traffic pane open          | ✅ code                                    | –                |
| M16 | Menu: Quit / Disconnect and Quit                                             | any        | quit path                                | ✅                                         | rule 2           |
| M17 | App menu Quit / Cmd-Q / Dock menu Quit                                       | any        | quit path                                | ❌ `stop` only, no disconnect (GNO-1584)   | [M4], rule 2     |
| M18 | App menu Quit item, live                                                     | any        | reads "Disconnect and Quit"              | ❌ reads "Quit Gnosis VPN" (GNO-1591)      | rule 2, [P3]     |
| M19 | Logout / shutdown                                                            | any        | quit path, no dialog                     | ❌ `stop` only (GNO-1584)                  | [M4], [P3], [T2] |
| M20 | Force Quit / `kill -9`                                                       | any        | rule 3; next start replaces the probe    | ✅                                         | rule 3           |
| M21 | Tray item hidden (notch overflow, "Allow in the Menu Bar" off, Cmd-drag out) | H          | window back via M6                       | ❌ via M9 only (GNO-1580)                  | [M3], [M6]       |

Notes:

- **M6.** AppKit calls `applicationShouldHandleReopen` [M1]. tao returns
  `has_visible_windows` to AppKit itself, so with the window hidden AppKit does
  nothing, and the app MUST show the window from
  `RunEvent::Reopen { has_visible_windows: false }` [T1].
- **M9.** The single-instance plugin fires only when a new process starts. A
  Finder/Dock reopen starts none, so it never reaches the plugin [T3]. The
  plugin callback skips `unminimize`, unlike `show_main_window` (rule 4).
- **M17–M19.** The default menu's Quit, the Dock menu and logout all send
  `terminate:`. tao has no `applicationShouldTerminate:`, so `ExitRequested` /
  `prevent_exit` never see them and only `RunEvent::Exit` runs [T2]. The quit
  path therefore belongs in the Exit handler. The label needs a custom app-menu
  Quit item.

## Linux

The app runs as X11 (`GDK_BACKEND=x11`, `src-tauri/src/main.rs`), so it runs
under XWayland on Wayland sessions. The tray is libappindicator via tray-icon
0.24.2, which emits no click events on Linux [T4]. Measured: app 1.4.1,
disconnected, on Ubuntu 24.04 GNOME (AppIndicator extension), Fedora GNOME (no
tray host), Xfce X11 and KDE Plasma (GNO-1580).

| #   | Action                                                           | From       | Expected                                                   | Current                                                                         | Source                       |
| --- | ---------------------------------------------------------------- | ---------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------- |
| L1  | Cold launch                                                      | –          | window shown + focused, tray item present                  | ✅                                                                              | –                            |
| L2  | Cold launch, Start minimized, tray host present                  | –          | hidden, tray item present                                  | ✅ code                                                                         | –                            |
| L3  | Cold launch, Start minimized, **no tray host**                   | –          | **window shown** (Start minimized ignored)                 | ❌ code: hidden, nothing on screen (GNO-1592)                                   | [L1], [P2]                   |
| L4  | Close button / Alt+F4, tray host present                         | F, U       | hidden, process keeps running                              | ✅                                                                              | [P2]                         |
| L5  | Close button / Alt+F4, no tray host                              | F, U       | hidden; a visible quit stays reachable                     | ❌ no way to quit (GNO-1590)                                                    | [P2], rule 5                 |
| L6  | Ctrl-W                                                           | F          | same as L4                                                 | ❌ code: no-op (GNO-1593)                                                       | [G1]                         |
| L7  | Minimize                                                         | F, U       | minimized in taskbar/dash                                  | not measured                                                                    | –                            |
| L8  | Launcher (app grid / dash / taskbar) or running the binary again | H, M, F, U | window shown + unminimized + focused; second process exits | ✅ shown on all four; ❌ not focused on Ubuntu GNOME (GNO-1589); M not measured | [T3], [P1], [P2], [L6], [L7] |
| L9  | Tray left-click                                                  | any        | tray menu opens                                            | ✅                                                                              | [T4], [L2], [L3], [L4]       |
| L10 | Tray middle / right-click                                        | any        | menu (right); nothing required (middle)                    | not measured                                                                    | [L1], [L4]                   |
| L11 | Menu items Show, Settings, Usage, Live traffic, Check update     | any        | as M13–M15                                                 | ✅                                                                              | –                            |
| L12 | Menu: Quit / Disconnect and Quit                                 | any        | quit path                                                  | ✅                                                                              | rule 2                       |
| L13 | Ctrl-Q                                                           | F          | quit path                                                  | ❌ no-op (GNO-1588)                                                             | [G1]                         |
| L14 | Logout / SIGTERM                                                 | any        | quit path, no dialog (same as M19)                         | ❌ dies without Exit handler (GNO-1587)                                         | [L5], rule 2                 |
| L15 | SIGKILL                                                          | any        | rule 3                                                     | ✅                                                                              | rule 3                       |

Notes:

- **L8 focus.** A launcher hands the new process an activation token
  (`XDG_ACTIVATION_TOKEN` / `DESKTOP_STARTUP_ID`) [L6]. The plugin forwards only
  argv and cwd [T3], so the running instance presents without a fresh timestamp,
  and Mutter may refuse focus [L7].
- **L9.** KDE sends `Activate` on left click. The libappindicator version the
  distro ships answers with an error (left-click activate exists only from
  ayatana 0.6.0, 2026-06), so KDE shows the menu instead [L2], [L4]. GNOME's
  extension opens the menu on a single click [L3]. The left-click toggle in
  `tray.rs` is macOS-only in practice.
- **L14.** Neither the app nor tauri 2.11.5 / tao 0.35.3 handles SIGTERM.

## Quit paths and the connection

| Path                                        | Runs app code     | Disconnect sequence | Worker                                                                   |
| ------------------------------------------- | ----------------- | ------------------- | ------------------------------------------------------------------------ |
| Tray Quit / Disconnect and Quit             | yes               | yes                 | stopped (`stop`)                                                         |
| macOS app menu / Cmd-Q / Dock menu / logout | Exit handler only | **no**              | stopped (`stop`)                                                         |
| Linux logout / SIGTERM                      | **no**            | no                  | disconnected: stops after 10 s keep-alive; live: stays up (not measured) |
| Force Quit / SIGKILL / crash                | no                | no                  | as above                                                                 |

`stop` cancels the worker's connection without the regular disconnect sequence,
so a quit that only reaches `stop` while live skips the exit-side teardown
(GNO-1584).

## Comparable apps

| App                     | Close                        | Reopen                                       | Quit while connected                                  |
| ----------------------- | ---------------------------- | -------------------------------------------- | ----------------------------------------------------- |
| Mullvad (Electron)      | hides                        | `activate` + `second-instance` show window   | tray "Disconnect & quit"; Cmd-Q keeps tunnel          |
| Proton VPN macOS        | –                            | `applicationShouldHandleReopen` opens window | confirm, then disconnect; logout disconnects silently |
| Proton VPN Linux        | hides; quits if no tray host | GApplication `activate` → `present()`        | confirm, then disconnect                              |
| WireGuard macOS         | Accessory, keeps running     | no reopen handler; menu bar only             | tunnel stays up                                       |
| Tailscale Linux systray | no window                    | –                                            | tunnel stays up                                       |

Details: [P1]–[P5].

## Sources

Code at gnosis_vpn-app `05e8903c`: `src-tauri/src/lib.rs` — close handler
L490–507, `hide_to_tray` L198–206, single-instance L266–277, tray Quit L361–382,
initial visibility L509–527, run loop (Exit only) L598–651.
`src-tauri/src/tray.rs` — toggle L45–58, `show_main_window` L60–72, left-click
L74–83. `src-tauri/src/commands.rs` — Quit label L716–720. Client `stop`:
[gnosis_vpn-root/src/main.rs#L1146-L1160](https://github.com/gnosis/gnosis_vpn-client/blob/4b00cd8ef65e5644b14e61901ccab7456db8ab2d/gnosis_vpn-root/src/main.rs#L1146-L1160).
Measurements: GNO-1580.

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
- **[M6]** Menu Bar settings, "Allow in the Menu Bar" per app (confirmed for the
  current guide; the Tahoe 26 page could not be fetched); notch:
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
- **[P4]** Tailscale Linux systray: GNOME needs the AppIndicator extension; Quit
  leaves `tailscaled` up. https://tailscale.com/kb/1597/linux-systray
- **[P5]** Tailscale macOS: "Quit (Leave VPN Active)" in the debug menu.
  https://tailscale.com/docs/reference/debug-menu
