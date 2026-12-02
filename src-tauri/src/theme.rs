//! Theme detection and change handling for app windows.
//! Provides OS theme detection, OS theme change monitoring on Linux via the XDG Desktop Portal,
//! and pins the window theme when the user picks Light or Dark.

use crate::settings::{SettingsStore, ThemePreference};

use tauri::{AppHandle, Emitter, Manager};

#[cfg(target_os = "linux")]
use ashpd::desktop::settings::{ColorScheme, Settings as XdgSettings};
#[cfg(target_os = "linux")]
use futures_core::Stream;
#[cfg(target_os = "linux")]
use std::io::BufRead;
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};

/// On Linux, query the XDG Desktop Portal for the current color scheme.
/// NoPreference is treated as light
/// Spawns on Tauri's tokio runtime and blocks on the channel — avoids blocking the main thread's
/// tokio context while still waiting for the real D-Bus response.
#[cfg(target_os = "linux")]
fn linux_theme_from_portal() -> Option<tauri::Theme> {
    // find a balance between delaying and not hanging
    const PORTAL_TIMEOUT_MS: u64 = 222;
    let (tx, rx) = std::sync::mpsc::channel();
    tauri::async_runtime::spawn(async move {
        let result: Option<tauri::Theme> = async {
            let settings = XdgSettings::new().await.ok()?;
            let scheme = settings.color_scheme().await.ok()?;
            match scheme {
                ColorScheme::PreferDark => Some(tauri::Theme::Dark),
                // NoPreference treated as light: GNOME uses it to signal "user chose light"
                ColorScheme::PreferLight | ColorScheme::NoPreference => Some(tauri::Theme::Light),
            }
        }
        .await;
        let _ = tx.send(result);
    });
    // Fall back immediately if the portal is slow or unavailable — caller falls through to dark_light::detect().
    let theme = rx
        .recv_timeout(std::time::Duration::from_millis(PORTAL_TIMEOUT_MS))
        .ok()
        .flatten();
    if theme.is_none() {
        tracing::debug!(target: "theme", "XDG portal theme query timed out or unavailable");
    }
    theme
}

/// Reports an OS theme change to the frontend and, on Auto, moves the native window with it.
#[cfg(target_os = "linux")]
fn os_theme_changed(app: &AppHandle, theme: tauri::Theme) {
    let _ = app.emit("os-theme-changed", theme_name(theme));
    if app.state::<SettingsStore>().current().theme == ThemePreference::Auto {
        set_window_theme(app, Some(theme));
    }
}

/// Fallback theme monitor for environments without a working XDG Desktop Portal.
/// Watches gsettings color-scheme and gtk-theme keys and emits "os-theme-changed".
#[cfg(target_os = "linux")]
fn spawn_gsettings_monitor(app: AppHandle) {
    tracing::info!(target: "theme", "starting gsettings theme monitor");
    fn run_monitor(
        app: AppHandle,
        key: &'static str,
        to_theme: impl Fn(&str) -> Option<tauri::Theme> + Send + 'static,
    ) {
        std::thread::spawn(move || {
            let mut child = match Command::new("gsettings")
                .args(["monitor", "org.gnome.desktop.interface", key])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(c) => c,
                Err(e) => {
                    tracing::warn!(target: "theme", %key, error = %e, "cannot spawn gsettings monitor");
                    return;
                }
            };
            let Some(stdout) = child.stdout.take() else {
                tracing::warn!(target: "theme", %key, "gsettings monitor has no stdout");
                return;
            };
            let reader = std::io::BufReader::new(stdout);
            for line_result in reader.lines() {
                let line = match line_result {
                    Ok(l) => l,
                    Err(e) => {
                        tracing::warn!(target: "theme", error = %e, "gsettings monitor read error");
                        break;
                    }
                };
                if let Some(theme) = to_theme(&line) {
                    tracing::info!(target: "theme", theme = theme_name(theme), %key, "os theme changed");
                    os_theme_changed(&app, theme);
                }
            }
        });
    }
    run_monitor(app.clone(), "color-scheme", |line| {
        if line.contains("prefer-dark") {
            Some(tauri::Theme::Dark)
        } else if line.contains("prefer-light") {
            Some(tauri::Theme::Light)
        } else {
            None
        }
    });
    run_monitor(app, "gtk-theme", |line| {
        let lower = line.to_lowercase();
        if lower.contains("-dark") || lower.contains("dark") {
            Some(tauri::Theme::Dark)
        } else if !line.is_empty() {
            Some(tauri::Theme::Light)
        } else {
            None
        }
    });
}

/// On Linux, Tauri's onThemeChanged is not emitted when the OS theme changes.
/// Tries the XDG Desktop Portal first; falls back to gsettings monitor if unavailable.
/// Emits "os-theme-changed" to all windows on change.
#[cfg(target_os = "linux")]
pub fn spawn_linux_theme_monitor(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let settings = match XdgSettings::new().await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(target: "theme", cause = "portal unavailable", error = %e, "falling back to gsettings monitor");
                spawn_gsettings_monitor(app);
                return;
            }
        };
        let stream = match settings.receive_color_scheme_changed().await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(target: "theme", cause = "portal subscription failed", error = %e, "falling back to gsettings monitor");
                spawn_gsettings_monitor(app);
                return;
            }
        };
        let mut stream = std::pin::pin!(stream);
        while let Some(color_scheme) =
            std::future::poll_fn(|cx| stream.as_mut().poll_next(cx)).await
        {
            // NoPreference is treated as light: on GNOME/Debian, switching to light
            // emits NoPreference rather than PreferLight.
            let theme = if matches!(color_scheme, ColorScheme::PreferDark) {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            };
            tracing::info!(target: "theme", theme = theme_name(theme), "os theme changed");
            os_theme_changed(&app, theme);
        }
        // Stream ended (portal restart/disconnect) — fall back so monitoring continues.
        tracing::warn!(target: "theme", cause = "portal stream ended", "falling back to gsettings monitor");
        spawn_gsettings_monitor(app);
    });
}

/// The OS theme right now. Defaults to dark theme.
fn system_theme() -> tauri::Theme {
    #[cfg(target_os = "linux")]
    {
        // Query XDG portal directly
        if let Some(t) = linux_theme_from_portal() {
            return t;
        }
    }

    let mode = dark_light::detect()
        .map_err(|e| {
            tracing::warn!(target: "theme", error = %e, "failed to detect OS theme");
        })
        .unwrap_or(dark_light::Mode::Unspecified);

    match mode {
        dark_light::Mode::Dark => tauri::Theme::Dark,
        dark_light::Mode::Light => tauri::Theme::Light,
        dark_light::Mode::Unspecified => tauri::Theme::Dark,
    }
}

fn theme_name(theme: tauri::Theme) -> &'static str {
    match theme {
        tauri::Theme::Light => "light",
        _ => "dark",
    }
}

fn set_window_theme(app: &AppHandle, theme: Option<tauri::Theme>) {
    for window in app.webview_windows().into_values() {
        if let Err(e) = window.set_theme(theme) {
            tracing::warn!(target: "theme", error = %e, "cannot set window theme");
        }
    }
}

/// Pins the native window theme (title bar, `prefers-color-scheme`) to the user's choice.
/// Auto hands it back to the OS and re-sends the OS theme, which the pin may have masked.
pub fn apply_preference(app: &AppHandle, pref: ThemePreference) {
    tracing::info!(target: "theme", preference = ?pref, "applying theme preference");
    match pref {
        ThemePreference::Light => set_window_theme(app, Some(tauri::Theme::Light)),
        ThemePreference::Dark => set_window_theme(app, Some(tauri::Theme::Dark)),
        ThemePreference::Auto => {
            let app = app.clone();
            // the portal query blocks for up to its timeout
            tauri::async_runtime::spawn_blocking(move || {
                let os = system_theme();
                // a Light/Dark pick made during that query keeps its pin
                if app.state::<SettingsStore>().current().theme != ThemePreference::Auto {
                    return;
                }
                // GTK reads None as light, so Linux pins the OS theme instead
                #[cfg(target_os = "linux")]
                set_window_theme(&app, Some(os));
                #[cfg(not(target_os = "linux"))]
                set_window_theme(&app, None);
                let _ = app.emit("os-theme-changed", theme_name(os));
            });
        }
    }
}
