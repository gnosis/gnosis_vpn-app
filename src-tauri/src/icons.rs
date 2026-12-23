use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use tauri::image::Image;
use tauri::{AppHandle, Manager, tray::TrayIcon};

use tokio::time::sleep;

use crate::commands::set_app_icon;
use gnosis_vpn_ipc as ipc;

use crate::types::{BalanceResponse, BlockedBy, ConnectionState};

// App icon constants
pub const APP_ICON_CONNECTED: &str = "app-icon-connected.png";
pub const APP_ICON_CONNECTED_LOW_FUNDS: &str = "app-icon-connected-low-funds.png";
pub const APP_ICON_CONNECTED_OUT_OF_FUNDS: &str = "app-icon-connected-out-of-funds.png";
pub const APP_ICON_CONNECTED_STALLED: &str = "app-icon-connected-stalled.png";
pub const APP_ICON_CONNECTED_STALLED_LOW_FUNDS: &str = "app-icon-connected-stalled-low-funds.png";
pub const APP_ICON_CONNECTED_STALLED_OUT_OF_FUNDS: &str =
    "app-icon-connected-stalled-out-of-funds.png";
pub const APP_ICON_CONNECTING_1: &str = "app-icon-connecting-1.png";
pub const APP_ICON_CONNECTING_2: &str = "app-icon-connecting-2.png";
pub const APP_ICON_CONNECTING_LOW_FUNDS_1: &str = "app-icon-connecting-low-funds-1.png";
pub const APP_ICON_CONNECTING_LOW_FUNDS_2: &str = "app-icon-connecting-low-funds-2.png";
pub const APP_ICON_CONNECTING_OUT_OF_FUNDS_1: &str = "app-icon-connecting-out-of-funds-1.png";
pub const APP_ICON_CONNECTING_OUT_OF_FUNDS_2: &str = "app-icon-connecting-out-of-funds-2.png";
pub const APP_ICON_DISCONNECTED: &str = "app-icon-disconnected.png";
pub const APP_ICON_DISCONNECTED_LOW_FUNDS: &str = "app-icon-disconnected-low-funds.png";
pub const APP_ICON_DISCONNECTED_OUT_OF_FUNDS: &str = "app-icon-disconnected-out-of-funds.png";
pub const APP_ICON_IN_USE: &str = "app-icon-in-use.png";
pub const APP_ICON_SERVICE_DOWN: &str = "app-icon-service-down.png";
pub const APP_ICON_LOCKDOWN: &str = "app-icon-lockdown.png";

// Tray icon constants (macOS renders them alpha-only via template mode)
pub const TRAY_ICON_CONNECTED: &str = "tray-icons/tray-icon-connected.png";
pub const TRAY_ICON_CONNECTED_LOW_FUNDS: &str = "tray-icons/tray-icon-connected-low-funds.png";
pub const TRAY_ICON_CONNECTED_OUT_OF_FUNDS: &str =
    "tray-icons/tray-icon-connected-out-of-funds.png";
pub const TRAY_ICON_CONNECTED_STALLED: &str = "tray-icons/tray-icon-connected-stalled.png";
pub const TRAY_ICON_CONNECTED_STALLED_LOW_FUNDS: &str =
    "tray-icons/tray-icon-connected-stalled-low-funds.png";
pub const TRAY_ICON_CONNECTED_STALLED_OUT_OF_FUNDS: &str =
    "tray-icons/tray-icon-connected-stalled-out-of-funds.png";
pub const TRAY_ICON_CONNECTING_1: &str = "tray-icons/tray-icon-connecting-1.png";
pub const TRAY_ICON_CONNECTING_2: &str = "tray-icons/tray-icon-connecting-2.png";
pub const TRAY_ICON_CONNECTING_LOW_FUNDS_1: &str =
    "tray-icons/tray-icon-connecting-low-funds-1.png";
pub const TRAY_ICON_CONNECTING_LOW_FUNDS_2: &str =
    "tray-icons/tray-icon-connecting-low-funds-2.png";
pub const TRAY_ICON_CONNECTING_OUT_OF_FUNDS_1: &str =
    "tray-icons/tray-icon-connecting-out-of-funds-1.png";
pub const TRAY_ICON_CONNECTING_OUT_OF_FUNDS_2: &str =
    "tray-icons/tray-icon-connecting-out-of-funds-2.png";
pub const TRAY_ICON_DISCONNECTED: &str = "tray-icons/tray-icon-disconnected.png";
pub const TRAY_ICON_DISCONNECTED_LOW_FUNDS: &str =
    "tray-icons/tray-icon-disconnected-low-funds.png";
pub const TRAY_ICON_DISCONNECTED_OUT_OF_FUNDS: &str =
    "tray-icons/tray-icon-disconnected-out-of-funds.png";
pub const TRAY_ICON_IN_USE: &str = "tray-icons/tray-icon-in-use.png";
pub const TRAY_ICON_SERVICE_DOWN: &str = "tray-icons/tray-icon-service-down.png";
pub const TRAY_ICON_LOCKDOWN: &str = "tray-icons/tray-icon-lockdown.png";

// Linux tray icon constants (theme-independent, full-color app icon design
// with a circular rather than square backdrop, so it reads as a badge next
// to flat symbolic tray icons; see derive-tray-icons.py)
pub const TRAY_ICON_LINUX_CONNECTED: &str = "tray-icons/linux/connected.png";
pub const TRAY_ICON_LINUX_CONNECTED_LOW_FUNDS: &str = "tray-icons/linux/connected-low-funds.png";
pub const TRAY_ICON_LINUX_CONNECTED_OUT_OF_FUNDS: &str =
    "tray-icons/linux/connected-out-of-funds.png";
pub const TRAY_ICON_LINUX_CONNECTED_STALLED: &str = "tray-icons/linux/connected-stalled.png";
pub const TRAY_ICON_LINUX_CONNECTED_STALLED_LOW_FUNDS: &str =
    "tray-icons/linux/connected-stalled-low-funds.png";
pub const TRAY_ICON_LINUX_CONNECTED_STALLED_OUT_OF_FUNDS: &str =
    "tray-icons/linux/connected-stalled-out-of-funds.png";
pub const TRAY_ICON_LINUX_CONNECTING_1: &str = "tray-icons/linux/connecting-1.png";
pub const TRAY_ICON_LINUX_CONNECTING_2: &str = "tray-icons/linux/connecting-2.png";
pub const TRAY_ICON_LINUX_CONNECTING_LOW_FUNDS_1: &str =
    "tray-icons/linux/connecting-low-funds-1.png";
pub const TRAY_ICON_LINUX_CONNECTING_LOW_FUNDS_2: &str =
    "tray-icons/linux/connecting-low-funds-2.png";
pub const TRAY_ICON_LINUX_CONNECTING_OUT_OF_FUNDS_1: &str =
    "tray-icons/linux/connecting-out-of-funds-1.png";
pub const TRAY_ICON_LINUX_CONNECTING_OUT_OF_FUNDS_2: &str =
    "tray-icons/linux/connecting-out-of-funds-2.png";
pub const TRAY_ICON_LINUX_DISCONNECTED: &str = "tray-icons/linux/disconnected.png";
pub const TRAY_ICON_LINUX_DISCONNECTED_LOW_FUNDS: &str =
    "tray-icons/linux/disconnected-low-funds.png";
pub const TRAY_ICON_LINUX_DISCONNECTED_OUT_OF_FUNDS: &str =
    "tray-icons/linux/disconnected-out-of-funds.png";
pub const TRAY_ICON_LINUX_IN_USE: &str = "tray-icons/linux/in-use.png";
pub const TRAY_ICON_LINUX_SERVICE_DOWN: &str = "tray-icons/linux/service-down.png";
pub const TRAY_ICON_LINUX_LOCKDOWN: &str = "tray-icons/linux/lockdown.png";

// State to hold a reference to the tray icon so we can update it
pub struct TrayIconState {
    pub tray: Mutex<TrayIcon<tauri::Wry>>,
    pub current_icon: Mutex<String>,
}

// Every icon, loaded once at startup. The connecting animation swaps icons
// several times a second, so reading and decoding PNGs on demand would burn
// CPU on every frame. Loading eagerly also keeps the maps immutable — no
// locking needed.
pub struct IconCache {
    tray: HashMap<String, Image<'static>>,
    // The dock icon needs a different payload per platform: macOS feeds raw
    // PNG bytes to NSImage, Linux feeds decoded RGBA to window.set_icon.
    #[cfg(target_os = "macos")]
    app: HashMap<String, Arc<Vec<u8>>>,
    #[cfg(target_os = "linux")]
    app: HashMap<String, Image<'static>>,
}

impl IconCache {
    pub fn load(resource_dir: &Path) -> Result<Self, String> {
        let icons_dir = resource_dir.join("icons");
        let tray_subdir = if cfg!(target_os = "linux") {
            "tray-icons/linux"
        } else {
            "tray-icons"
        };
        let cache = Self {
            tray: load_images(&icons_dir.join(tray_subdir), &format!("{tray_subdir}/"))?,
            #[cfg(target_os = "macos")]
            app: load_bytes(&icons_dir.join("app-icons"))?,
            #[cfg(target_os = "linux")]
            app: load_images(&icons_dir.join("app-icons"), "")?,
        };
        tracing::info!(
            dir = %icons_dir.display(),
            tray_icons = cache.tray.len(),
            app_icons = cache.app.len(),
            "icon cache loaded",
        );
        Ok(cache)
    }

    pub fn tray_image(&self, icon_name: &str) -> Option<Image<'static>> {
        self.tray.get(icon_name).cloned()
    }

    // The app icon lookups double as the allowlist for the set_app_icon
    // command: unknown names simply miss the cache.
    #[cfg(target_os = "macos")]
    pub fn app_icon_bytes(&self, icon_name: &str) -> Option<Arc<Vec<u8>>> {
        self.app.get(icon_name).cloned()
    }

    #[cfg(target_os = "linux")]
    pub fn app_icon_image(&self, icon_name: &str) -> Option<Image<'static>> {
        self.app.get(icon_name).cloned()
    }
}

// Decodes every PNG directly inside `dir`, keyed by `key_prefix` + file name.
fn load_images(dir: &Path, key_prefix: &str) -> Result<HashMap<String, Image<'static>>, String> {
    let mut images = HashMap::new();
    for (name, path) in png_files(dir)? {
        let image = Image::from_path(&path)
            .map_err(|e| format!("Failed to decode {}: {e}", path.display()))?;
        images.insert(format!("{key_prefix}{name}"), image);
    }
    Ok(images)
}

#[cfg(target_os = "macos")]
fn load_bytes(dir: &Path) -> Result<HashMap<String, Arc<Vec<u8>>>, String> {
    let mut bytes = HashMap::new();
    for (name, path) in png_files(dir)? {
        let data =
            std::fs::read(&path).map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
        bytes.insert(name, Arc::new(data));
    }
    Ok(bytes)
}

// Lists the PNG files directly inside `dir` as (file name, full path) pairs.
fn png_files(dir: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("Failed to read {}: {e}", dir.display()))?;
    let mut files = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        let is_png = path.extension().and_then(|e| e.to_str()) == Some("png");
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if is_png {
            let name = name.to_string();
            files.push((name, path));
        }
    }
    Ok(files)
}

// App (dock) icon state shared between the status and balance poll loops
// (writers) and the heartbeat task (reader). One Mutex over all fields so a
// reader never observes a mix of old and new state.
pub struct IconState {
    pub is_animating: bool,
    // Last dock icon written, used to skip redundant repaints.
    pub current_icon: String,
    // None until the first repaint.
    pub funds_level: Option<FundsLevel>,
}

impl IconState {
    // Records a freshly polled status. Returns the dock icon to repaint, or
    // None when it is unchanged or the heartbeat owns icon updates (animating).
    pub fn apply_status(
        &mut self,
        conn_state: &ConnectionState,
        level: FundsLevel,
    ) -> Option<String> {
        self.funds_level = Some(level);
        self.is_animating = is_animating_state(conn_state);
        if self.is_animating {
            return None;
        }
        let icon_name = determine_app_icon(conn_state, level);
        if self.current_icon == icon_name {
            return None;
        }
        self.current_icon = icon_name.clone();
        Some(icon_name)
    }
}

// Busy animation states; Disconnecting is excluded, a teardown reads as idle.
pub fn is_animating_state(conn_state: &ConnectionState) -> bool {
    matches!(
        conn_state,
        ConnectionState::Connecting(_) | ConnectionState::Reconnecting(_)
    )
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FundsLevel {
    Sufficient,
    Low,
    Empty,
}

impl From<ipc::FundingLevel> for FundsLevel {
    fn from(level: ipc::FundingLevel) -> Self {
        match level {
            ipc::FundingLevel::Good => FundsLevel::Sufficient,
            ipc::FundingLevel::Low => FundsLevel::Low,
            ipc::FundingLevel::Empty => FundsLevel::Empty,
        }
    }
}

// Prefers the balance poll's fresher status, falling back to the status poll's.
pub fn funds_level(run_mode: &ipc::RunMode, balance: Option<&BalanceResponse>) -> FundsLevel {
    let run_mode_status = match run_mode {
        ipc::RunMode::Running { funding_status, .. } => funding_status.as_ref(),
        _ => return FundsLevel::Sufficient,
    };
    let Some(status) = balance
        .and_then(|b| b.funding_status.as_ref())
        .or(run_mode_status)
    else {
        return FundsLevel::Sufficient;
    };
    status.traffic.into()
}

// Animation frame pair for the connecting/reconnecting states.
pub fn connecting_frames(level: FundsLevel) -> (&'static str, &'static str) {
    match level {
        FundsLevel::Sufficient => (APP_ICON_CONNECTING_1, APP_ICON_CONNECTING_2),
        FundsLevel::Low => (
            APP_ICON_CONNECTING_LOW_FUNDS_1,
            APP_ICON_CONNECTING_LOW_FUNDS_2,
        ),
        FundsLevel::Empty => (
            APP_ICON_CONNECTING_OUT_OF_FUNDS_1,
            APP_ICON_CONNECTING_OUT_OF_FUNDS_2,
        ),
    }
}

// Tray twin of connecting_frames.
pub fn connecting_tray_frames(level: FundsLevel) -> (&'static str, &'static str) {
    if cfg!(target_os = "linux") {
        match level {
            FundsLevel::Sufficient => (TRAY_ICON_LINUX_CONNECTING_1, TRAY_ICON_LINUX_CONNECTING_2),
            FundsLevel::Low => (
                TRAY_ICON_LINUX_CONNECTING_LOW_FUNDS_1,
                TRAY_ICON_LINUX_CONNECTING_LOW_FUNDS_2,
            ),
            FundsLevel::Empty => (
                TRAY_ICON_LINUX_CONNECTING_OUT_OF_FUNDS_1,
                TRAY_ICON_LINUX_CONNECTING_OUT_OF_FUNDS_2,
            ),
        }
    } else {
        match level {
            FundsLevel::Sufficient => (TRAY_ICON_CONNECTING_1, TRAY_ICON_CONNECTING_2),
            FundsLevel::Low => (
                TRAY_ICON_CONNECTING_LOW_FUNDS_1,
                TRAY_ICON_CONNECTING_LOW_FUNDS_2,
            ),
            FundsLevel::Empty => (
                TRAY_ICON_CONNECTING_OUT_OF_FUNDS_1,
                TRAY_ICON_CONNECTING_OUT_OF_FUNDS_2,
            ),
        }
    }
}

pub fn update_icon_name_if_changed(current: &Mutex<String>, next: &str) -> bool {
    match current.lock() {
        Ok(mut guard) => {
            if guard.as_str() == next {
                false
            } else {
                *guard = next.to_string();
                true
            }
        }
        Err(e) => {
            tracing::warn!(error = %e, "failed to lock current_icon mutex");
            true
        }
    }
}

pub fn determine_app_icon(connection_state: &ConnectionState, level: FundsLevel) -> String {
    let icon = match connection_state {
        ConnectionState::Connected { stalled: true, .. } => match level {
            FundsLevel::Sufficient => APP_ICON_CONNECTED_STALLED,
            FundsLevel::Low => APP_ICON_CONNECTED_STALLED_LOW_FUNDS,
            FundsLevel::Empty => APP_ICON_CONNECTED_STALLED_OUT_OF_FUNDS,
        },
        ConnectionState::Connected { .. } => match level {
            FundsLevel::Sufficient => APP_ICON_CONNECTED,
            FundsLevel::Low => APP_ICON_CONNECTED_LOW_FUNDS,
            FundsLevel::Empty => APP_ICON_CONNECTED_OUT_OF_FUNDS,
        },
        ConnectionState::Connecting(_) | ConnectionState::Reconnecting(_) => {
            connecting_frames(level).0 // Will be animated by heartbeat
        }
        // TODO(GNO-672): a failed worker or unreadable state has no glyph of its own yet.
        ConnectionState::Disconnecting
        | ConnectionState::Disconnected
        | ConnectionState::Blocked(BlockedBy::WorkerFailed | BlockedBy::StateUnreadable) => {
            match level {
                FundsLevel::Sufficient => APP_ICON_DISCONNECTED,
                FundsLevel::Low => APP_ICON_DISCONNECTED_LOW_FUNDS,
                FundsLevel::Empty => APP_ICON_DISCONNECTED_OUT_OF_FUNDS,
            }
        }
        // No funds variants: neither a non-owner nor a stopped service has a balance to show.
        ConnectionState::InUseByOtherUser => APP_ICON_IN_USE,
        ConnectionState::ServiceNotRunning => APP_ICON_SERVICE_DOWN,
        // The shield takes the funds badge's slot; the main window still shows the balance.
        ConnectionState::Blocked(BlockedBy::Lockdown) => APP_ICON_LOCKDOWN,
    };
    icon.to_string()
}

pub fn determine_tray_icon(connection_state: &ConnectionState, level: FundsLevel) -> &'static str {
    if cfg!(target_os = "linux") {
        match connection_state {
            ConnectionState::Connected { stalled: true, .. } => match level {
                FundsLevel::Sufficient => TRAY_ICON_LINUX_CONNECTED_STALLED,
                FundsLevel::Low => TRAY_ICON_LINUX_CONNECTED_STALLED_LOW_FUNDS,
                FundsLevel::Empty => TRAY_ICON_LINUX_CONNECTED_STALLED_OUT_OF_FUNDS,
            },
            ConnectionState::Connected { .. } => match level {
                FundsLevel::Sufficient => TRAY_ICON_LINUX_CONNECTED,
                FundsLevel::Low => TRAY_ICON_LINUX_CONNECTED_LOW_FUNDS,
                FundsLevel::Empty => TRAY_ICON_LINUX_CONNECTED_OUT_OF_FUNDS,
            },
            ConnectionState::Connecting(_) | ConnectionState::Reconnecting(_) => {
                connecting_tray_frames(level).0 // Will be animated by heartbeat
            }
            // TODO(GNO-672): a failed worker or unreadable state has no glyph of its own yet.
            ConnectionState::Disconnecting
            | ConnectionState::Disconnected
            | ConnectionState::Blocked(BlockedBy::WorkerFailed | BlockedBy::StateUnreadable) => {
                match level {
                    FundsLevel::Sufficient => TRAY_ICON_LINUX_DISCONNECTED,
                    FundsLevel::Low => TRAY_ICON_LINUX_DISCONNECTED_LOW_FUNDS,
                    FundsLevel::Empty => TRAY_ICON_LINUX_DISCONNECTED_OUT_OF_FUNDS,
                }
            }
            ConnectionState::InUseByOtherUser => TRAY_ICON_LINUX_IN_USE,
            ConnectionState::ServiceNotRunning => TRAY_ICON_LINUX_SERVICE_DOWN,
            // The shield takes the funds badge's slot; the main window still shows the balance.
            ConnectionState::Blocked(BlockedBy::Lockdown) => TRAY_ICON_LINUX_LOCKDOWN,
        }
    } else {
        match connection_state {
            ConnectionState::Connected { stalled: true, .. } => match level {
                FundsLevel::Sufficient => TRAY_ICON_CONNECTED_STALLED,
                FundsLevel::Low => TRAY_ICON_CONNECTED_STALLED_LOW_FUNDS,
                FundsLevel::Empty => TRAY_ICON_CONNECTED_STALLED_OUT_OF_FUNDS,
            },
            ConnectionState::Connected { .. } => match level {
                FundsLevel::Sufficient => TRAY_ICON_CONNECTED,
                FundsLevel::Low => TRAY_ICON_CONNECTED_LOW_FUNDS,
                FundsLevel::Empty => TRAY_ICON_CONNECTED_OUT_OF_FUNDS,
            },
            ConnectionState::Connecting(_) | ConnectionState::Reconnecting(_) => {
                connecting_tray_frames(level).0 // Will be animated by heartbeat
            }
            // TODO(GNO-672): a failed worker or unreadable state has no glyph of its own yet.
            ConnectionState::Disconnecting
            | ConnectionState::Disconnected
            | ConnectionState::Blocked(BlockedBy::WorkerFailed | BlockedBy::StateUnreadable) => {
                match level {
                    FundsLevel::Sufficient => TRAY_ICON_DISCONNECTED,
                    FundsLevel::Low => TRAY_ICON_DISCONNECTED_LOW_FUNDS,
                    FundsLevel::Empty => TRAY_ICON_DISCONNECTED_OUT_OF_FUNDS,
                }
            }
            ConnectionState::InUseByOtherUser => TRAY_ICON_IN_USE,
            ConnectionState::ServiceNotRunning => TRAY_ICON_SERVICE_DOWN,
            // The shield takes the funds badge's slot; the main window still shows the balance.
            ConnectionState::Blocked(BlockedBy::Lockdown) => TRAY_ICON_LOCKDOWN,
        }
    }
}

pub fn update_tray_icon(
    app: &AppHandle,
    tray_icon_state: &TrayIconState,
    conn_state: &ConnectionState,
    level: FundsLevel,
) {
    let tray_icon_name = determine_tray_icon(conn_state, level);
    set_tray_icon_file(app, tray_icon_state, tray_icon_name);
}

pub fn set_tray_icon_file(app: &AppHandle, tray_icon_state: &TrayIconState, icon_name: &str) {
    if !update_icon_name_if_changed(&tray_icon_state.current_icon, icon_name) {
        return;
    }
    let Some(tray_image) = app.state::<IconCache>().tray_image(icon_name) else {
        tracing::warn!(icon_name, "tray icon not in cache");
        return;
    };
    match tray_icon_state.tray.lock() {
        Ok(guard) => {
            let _ = guard.set_icon(Some(tray_image));
            // this function only affects macOS and is a noop on other platforms
            let _ = guard.set_icon_as_template(true);
        }
        Err(e) => tracing::warn!(error = %e, "failed to lock tray icon"),
    }
}

// Animates both the app (dock) icon and the tray icon while connecting.
pub fn start_icon_heartbeat(
    app: AppHandle,
    icon_state: Arc<Mutex<IconState>>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        tracing::info!("icon heartbeat started");
        // Only this task alternates the frames, so the toggle lives here.
        let mut show_second_frame = false;
        // The animation ticks several times a second; log a repeating failure once.
        let mut last_warn: Option<String> = None;
        loop {
            // Snapshot under one lock; never hold it across an await.
            let level = match icon_state.lock() {
                Ok(guard) if guard.is_animating => guard.funds_level,
                _ => None,
            };
            let Some(level) = level else {
                sleep(Duration::from_millis(500)).await;
                continue;
            };

            let (frame_1, frame_2) = connecting_frames(level);
            let (tray_frame_1, tray_frame_2) = connecting_tray_frames(level);
            let (icon_name, tray_icon_name, sleep_duration) = if show_second_frame {
                (frame_2, tray_frame_2, Duration::from_millis(600))
            } else {
                (frame_1, tray_frame_1, Duration::from_millis(200))
            };
            show_second_frame = !show_second_frame;

            if let Ok(mut guard) = icon_state.lock() {
                guard.current_icon = icon_name.to_string();
            }

            match set_app_icon(app.clone(), icon_name.to_string()).await {
                Ok(()) => last_warn = None,
                Err(e) => crate::commands::warn_on_change(
                    &mut last_warn,
                    format!("failed to set app icon in heartbeat: {e}"),
                ),
            }

            set_tray_icon_file(&app, &app.state::<TrayIconState>(), tray_icon_name);

            sleep(sleep_duration).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ipc::{FundingLevel as LibFundingLevel, FundingStatus, RunMode};

    fn connected() -> ConnectionState {
        ConnectionState::Connected {
            exit: "x".into(),
            stalled: false,
        }
    }

    fn stalled() -> ConnectionState {
        ConnectionState::Connected {
            exit: "x".into(),
            stalled: true,
        }
    }

    fn running(status: Option<FundingStatus>) -> RunMode {
        RunMode::Running {
            funding_status: status,
            hopr_status: None,
            channel_maintenance: ipc::ChannelMaintenance::Ok,
        }
    }

    fn status(traffic: LibFundingLevel, gas: LibFundingLevel) -> FundingStatus {
        FundingStatus {
            traffic,
            gas,
            wxhopr_deficit: None,
            xdai_deficit: None,
            refill_shortfall: None,
        }
    }

    fn balance(status: Option<FundingStatus>) -> BalanceResponse {
        BalanceResponse {
            node: ipc::Balance::zero(),
            safe: ipc::Balance::zero(),
            channels_out: ipc::Balance::zero(),
            info: ipc::NodeInfo {
                node_address: ipc::Address::new([0u8; 20]),
                node_peer_id: "".into(),
                safe_address: ipc::Address::new([0u8; 20]),
            },
            funding_status: status,
            ideal_balance: None,
            capacity_allocations: None,
        }
    }

    #[test]
    fn funds_level_ignores_non_running_modes() {
        assert_eq!(
            funds_level(&RunMode::NotRunning, None),
            FundsLevel::Sufficient
        );
        assert_eq!(
            funds_level(&RunMode::Shutdown, None),
            FundsLevel::Sufficient
        );
        // even a drained balance is ignored outside Running
        let drained = balance(Some(status(LibFundingLevel::Empty, LibFundingLevel::Empty)));
        assert_eq!(
            funds_level(&RunMode::NotRunning, Some(&drained)),
            FundsLevel::Sufficient
        );
    }

    #[test]
    fn funds_level_sufficient_when_no_status_anywhere_yet() {
        assert_eq!(funds_level(&running(None), None), FundsLevel::Sufficient);
    }

    #[test]
    fn funds_level_reads_traffic_alone_from_balance() {
        let mode = running(None);
        let b = balance(Some(status(LibFundingLevel::Good, LibFundingLevel::Empty)));
        assert_eq!(funds_level(&mode, Some(&b)), FundsLevel::Sufficient);

        let b = balance(Some(status(LibFundingLevel::Empty, LibFundingLevel::Good)));
        assert_eq!(funds_level(&mode, Some(&b)), FundsLevel::Empty);
    }

    #[test]
    fn funds_level_falls_back_to_run_mode_status_without_balance() {
        let mode = running(Some(status(LibFundingLevel::Low, LibFundingLevel::Good)));
        assert_eq!(funds_level(&mode, None), FundsLevel::Low);
    }

    #[test]
    fn funds_level_prefers_balance_status_over_run_mode_status() {
        // stale run-mode status says Empty, fresher balance status wins.
        let mode = running(Some(status(LibFundingLevel::Empty, LibFundingLevel::Empty)));
        let b = balance(Some(status(LibFundingLevel::Good, LibFundingLevel::Good)));
        assert_eq!(funds_level(&mode, Some(&b)), FundsLevel::Sufficient);
    }

    #[test]
    fn app_icon_matrix() {
        let connected = connected();
        let connecting = ConnectionState::Connecting("x".into());
        let reconnecting = ConnectionState::Reconnecting("x".into());
        let disconnecting = ConnectionState::Disconnecting;
        let disconnected = ConnectionState::Disconnected;

        let sufficient = FundsLevel::Sufficient;
        let low = FundsLevel::Low;
        let empty = FundsLevel::Empty;

        assert_eq!(
            determine_app_icon(&connected, sufficient),
            APP_ICON_CONNECTED
        );
        assert_eq!(
            determine_app_icon(&connected, low),
            APP_ICON_CONNECTED_LOW_FUNDS
        );
        assert_eq!(
            determine_app_icon(&connected, empty),
            APP_ICON_CONNECTED_OUT_OF_FUNDS
        );

        let stalled = stalled();
        assert_eq!(
            determine_app_icon(&stalled, sufficient),
            APP_ICON_CONNECTED_STALLED
        );
        assert_eq!(
            determine_app_icon(&stalled, low),
            APP_ICON_CONNECTED_STALLED_LOW_FUNDS
        );
        assert_eq!(
            determine_app_icon(&stalled, empty),
            APP_ICON_CONNECTED_STALLED_OUT_OF_FUNDS
        );

        assert_eq!(
            determine_app_icon(&connecting, sufficient),
            APP_ICON_CONNECTING_1
        );
        assert_eq!(
            determine_app_icon(&connecting, low),
            APP_ICON_CONNECTING_LOW_FUNDS_1
        );
        assert_eq!(
            determine_app_icon(&connecting, empty),
            APP_ICON_CONNECTING_OUT_OF_FUNDS_1
        );

        assert_eq!(
            determine_app_icon(&reconnecting, sufficient),
            APP_ICON_CONNECTING_1
        );

        // disconnecting is not busy: it reads as disconnected
        assert_eq!(
            determine_app_icon(&disconnecting, sufficient),
            APP_ICON_DISCONNECTED
        );
        assert_eq!(
            determine_app_icon(&disconnecting, low),
            APP_ICON_DISCONNECTED_LOW_FUNDS
        );
        assert_eq!(
            determine_app_icon(&disconnecting, empty),
            APP_ICON_DISCONNECTED_OUT_OF_FUNDS
        );

        assert_eq!(
            determine_app_icon(&disconnected, sufficient),
            APP_ICON_DISCONNECTED
        );
        assert_eq!(
            determine_app_icon(&disconnected, low),
            APP_ICON_DISCONNECTED_LOW_FUNDS
        );
        assert_eq!(
            determine_app_icon(&disconnected, empty),
            APP_ICON_DISCONNECTED_OUT_OF_FUNDS
        );

        // the funds level is meaningless to a non-owner or without a service, one icon covers all three
        for level in [sufficient, low, empty] {
            assert_eq!(
                determine_app_icon(&ConnectionState::InUseByOtherUser, level),
                APP_ICON_IN_USE
            );
            assert_eq!(
                determine_app_icon(&ConnectionState::ServiceNotRunning, level),
                APP_ICON_SERVICE_DOWN
            );
            assert_eq!(
                determine_app_icon(&ConnectionState::Blocked(BlockedBy::Lockdown), level),
                APP_ICON_LOCKDOWN
            );
        }
    }

    #[test]
    fn tray_icon_matrix() {
        // determine_tray_icon branches on the host OS, so assert on the
        // state-derived name parts shared by both platform sets.
        let cases = [
            (connected(), FundsLevel::Sufficient, "connected.png"),
            (connected(), FundsLevel::Low, "connected-low-funds.png"),
            (connected(), FundsLevel::Empty, "connected-out-of-funds.png"),
            (stalled(), FundsLevel::Sufficient, "connected-stalled.png"),
            (
                stalled(),
                FundsLevel::Low,
                "connected-stalled-low-funds.png",
            ),
            (
                stalled(),
                FundsLevel::Empty,
                "connected-stalled-out-of-funds.png",
            ),
            (
                ConnectionState::Reconnecting("x".into()),
                FundsLevel::Sufficient,
                "connecting-1.png",
            ),
            (
                ConnectionState::Connecting("x".into()),
                FundsLevel::Low,
                "connecting-low-funds-1.png",
            ),
            (
                ConnectionState::Disconnecting,
                FundsLevel::Empty,
                "disconnected-out-of-funds.png",
            ),
            (
                ConnectionState::Disconnected,
                FundsLevel::Sufficient,
                "disconnected.png",
            ),
            (
                ConnectionState::Disconnected,
                FundsLevel::Low,
                "disconnected-low-funds.png",
            ),
            (
                ConnectionState::Disconnected,
                FundsLevel::Empty,
                "disconnected-out-of-funds.png",
            ),
            (
                ConnectionState::InUseByOtherUser,
                FundsLevel::Empty,
                "in-use.png",
            ),
            (
                ConnectionState::ServiceNotRunning,
                FundsLevel::Low,
                "service-down.png",
            ),
            (
                ConnectionState::Blocked(BlockedBy::Lockdown),
                FundsLevel::Empty,
                "lockdown.png",
            ),
        ];
        for (conn, level, expected_suffix) in cases {
            let icon = determine_tray_icon(&conn, level);
            assert!(
                icon.ends_with(expected_suffix),
                "{icon} should end with {expected_suffix}"
            );
        }
    }

    #[test]
    fn only_connecting_and_reconnecting_are_busy() {
        assert!(is_animating_state(&ConnectionState::Connecting("x".into())));
        assert!(is_animating_state(&ConnectionState::Reconnecting(
            "x".into()
        )));
        assert!(!is_animating_state(&ConnectionState::Disconnecting));
        assert!(!is_animating_state(&connected()));
        assert!(!is_animating_state(&stalled()));
        assert!(!is_animating_state(&ConnectionState::Disconnected));
        assert!(!is_animating_state(&ConnectionState::InUseByOtherUser));
        assert!(!is_animating_state(&ConnectionState::ServiceNotRunning));
    }

    #[test]
    fn connecting_tray_frames_per_level() {
        let cases = [
            (
                FundsLevel::Sufficient,
                "connecting-1.png",
                "connecting-2.png",
            ),
            (
                FundsLevel::Low,
                "connecting-low-funds-1.png",
                "connecting-low-funds-2.png",
            ),
            (
                FundsLevel::Empty,
                "connecting-out-of-funds-1.png",
                "connecting-out-of-funds-2.png",
            ),
        ];
        for (level, suffix_1, suffix_2) in cases {
            let (frame_1, frame_2) = connecting_tray_frames(level);
            assert!(
                frame_1.ends_with(suffix_1),
                "{frame_1} should end with {suffix_1}"
            );
            assert!(
                frame_2.ends_with(suffix_2),
                "{frame_2} should end with {suffix_2}"
            );
        }
    }
}
