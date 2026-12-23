use gnosis_vpn_ipc::{self as ipc, CallError, ServiceError};

use flate2::read::GzDecoder;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;
use zstd::stream::Encoder;

use std::fs::File;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::task::spawn_blocking;
use tokio::time::{self, Instant};

use crate::cli;
use crate::icons::{self, TrayIconState};
use crate::platform::{SystemInfo, get_system_info};
use crate::settings::SettingsStore;
use crate::toolkit;
use crate::tray;
use crate::types::{BalanceResponse, BlockedBy, ConnectionState, NamedStatus};
use crate::{AppStateCache, BalancePollingHandle, PollingExit, StatusPollingHandle};

/// Poll cap while the destination list is open; mirrors STATUS_POLL_FAST_MS in docs/destinationMode.md.
const STATUS_POLL_FAST: Duration = Duration::from_millis(500);
/// Connected with the window shown: the PIX data left moves by the second; hidden, only the tray reads status.
const STATUS_POLL_CONNECTED: Duration = Duration::from_secs(1);
const STATUS_POLL_IDLE: Duration = Duration::from_millis(2300);
/// The service answers from its own cache, which moves within seconds of a PIX payment.
const BALANCE_POLL: Duration = Duration::from_secs(5);
/// Hidden, the balance only feeds the tray and dock icons' funds level.
const BALANCE_POLL_HIDDEN: Duration = Duration::from_secs(60);
/// Status `Err` payload the frontend routes to its own screen; mirrors SERVICE_NOT_RUNNING_ERROR in vpnService.ts.
pub const SERVICE_NOT_RUNNING_ERROR: &str = "service_not_running";
/// Status `Err` payload while another local user owns the worker; mirrors IN_USE_BY_OTHER_USER_ERROR in vpnService.ts.
pub const IN_USE_BY_OTHER_USER_ERROR: &str = "in_use_by_other_user";
/// Command `Err` payload when root applied a change but could not save it; mirrors STATE_NOT_SAVED_ERROR in vpnService.ts.
pub const STATE_NOT_SAVED_ERROR: &str = "state_not_saved";
/// Same cap as the app's own rolling logs (logging::MAX_LOG_FILES).
const MAX_WORKER_LOG_FILES: usize = 7;

/// The ipc client blocks; socket calls are short, so a blocking-pool thread each is fine.
pub(crate) async fn on_socket<T: Send + 'static>(
    call: impl FnOnce(&Path) -> Result<T, CallError> + Send + 'static,
) -> Result<T, CallError> {
    tokio::task::spawn_blocking(move || call(&cli::socket_path()))
        .await
        .unwrap_or_else(|e| Err(CallError::Io(std::io::Error::other(e))))
}

/// The frontend words an unsaved state itself; the reason stays in our log.
fn command_error(error: CallError) -> String {
    match error {
        CallError::Service(ServiceError::StateNotSaved { .. }) => STATE_NOT_SAVED_ERROR.to_string(),
        other => other.to_string(),
    }
}

/// Poll/retry loops repeat the same failure every few seconds; log it only when it changes.
pub(crate) fn warn_on_change(last: &mut Option<String>, msg: String) {
    if last.as_deref() != Some(msg.as_str()) {
        tracing::warn!("{msg}");
        *last = Some(msg);
    }
}

/// Asks the toolkit for a decision and the current manifest. The three outcomes
/// that never fetched one come back as `Err`, with the strings the frontend uses.
#[tauri::command]
pub async fn check_update(skip_vpn: bool) -> Result<toolkit::CheckResult, String> {
    tracing::info!(target: "update", skip_vpn, "checking for update");
    let result = toolkit::check_update(None, skip_vpn).await.map_err(|e| {
        let msg = e.to_string();
        tracing::warn!(target: "update", error = %msg, "update check failed");
        msg
    })?;
    match &result.outcome {
        toolkit::CheckOutcome::VpnNotConnected => Err("VpnNotConnected".to_string()),
        toolkit::CheckOutcome::IntegrityError { error } => {
            tracing::warn!(target: "update", %error, "manifest integrity error");
            Err(format!("Integrity: {error}"))
        }
        toolkit::CheckOutcome::Error { error } => {
            tracing::warn!(target: "update", %error, "update check error");
            Err(error.clone())
        }
        _ => {
            tracing::info!(target: "update", channel = ?result.channel, "update manifest received");
            Ok(result)
        }
    }
}

async fn start_client_worker(keep_alive: Duration) -> Result<WorkerStart, String> {
    classify_start_client_response(on_socket(move |p| ipc::start_client(p, keep_alive)).await)
}

/// Whether root brought a worker up for us; a refusal may still leave a Status worth polling.
#[derive(Debug, PartialEq)]
enum WorkerStart {
    /// Go on to polling: the status loop also shows the in-use state.
    Ready,
    Refused(String),
}

fn classify_start_client_response(
    resp: Result<ipc::StartClientResponse, CallError>,
) -> Result<WorkerStart, String> {
    use ipc::StartClientResponse::{AlreadyRunning, SpawnFailed, Started};
    match resp {
        Ok(Started | AlreadyRunning) => Ok(WorkerStart::Ready),
        Err(CallError::Service(ServiceError::InUseByOtherUser)) => Ok(WorkerStart::Ready),
        Ok(SpawnFailed { reason }) => Ok(WorkerStart::Refused(format!(
            "The service could not start the client worker: {reason}"
        ))),
        Err(CallError::Service(ServiceError::RootCannotOwnWorker)) => {
            Err("Running the app as root is not supported".to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

fn worker_failure_blocks(status: &ipc::Status) -> bool {
    matches!(
        status.killswitch.policy,
        ipc::Policy::Blocked {
            reason: ipc::BlockReason::WorkerFailed { .. }
        }
    )
}

/// The user fixes a failed worker's cause outside the app (e.g. unlocks the home folder); our StartClient brings it back.
fn worker_needs_restart(status: &ipc::Status) -> bool {
    let no_worker = matches!(status.run_mode, ipc::RunMode::NotRunning);
    no_worker && worker_failure_blocks(status)
}

#[tauri::command]
pub async fn connect(
    id: String,
    polling_state: State<'_, Mutex<StatusPollingHandle>>,
) -> Result<ipc::ConnectResponse, String> {
    tracing::info!(target: "status", destination = %id, "connect requested");
    let resp = on_socket(move |p| ipc::connect(p, id.into()))
        .await
        .map_err(|e| {
            tracing::warn!(target: "status", error = %e, "connect failed");
            command_error(e)
        })?;
    match polling_state.lock() {
        Ok(guard) => guard.trigger.notify_one(),
        Err(e) => {
            tracing::warn!(target: "status", error = %e, "cannot trigger status poll after connect")
        }
    }
    Ok(resp)
}

/// The service mode the bootstrap setting asks for.
pub fn requested_mode(bootstrap_mode: bool) -> ipc::Mode {
    if bootstrap_mode {
        ipc::Mode::Bootstrap
    } else {
        ipc::Mode::Normal
    }
}

/// Switches the service between normal and bootstrap mode; a switch restarts its worker and ends
/// any connection, which the frontend then reconnects.
#[tauri::command]
pub async fn set_mode(
    bootstrap: bool,
    polling_state: State<'_, Mutex<StatusPollingHandle>>,
) -> Result<ipc::SetModeResponse, String> {
    let mode = requested_mode(bootstrap);
    tracing::info!(target: "status", ?mode, "mode change requested");
    let resp = on_socket(move |p| ipc::set_mode(p, mode))
        .await
        .map_err(|e| {
            tracing::warn!(target: "status", error = %e, "mode change failed");
            command_error(e)
        })?;
    match polling_state.lock() {
        Ok(guard) => guard.trigger.notify_one(),
        Err(e) => {
            tracing::warn!(target: "status", error = %e, "cannot trigger status poll after mode change")
        }
    }
    Ok(resp)
}

/// Changes only the killswitch settings given; the service answers with all of them, or refuses over an unreadable state.
#[tauri::command]
pub async fn set_killswitch(
    lockdown: Option<bool>,
    lan_lockdown: Option<bool>,
    polling_state: State<'_, Mutex<StatusPollingHandle>>,
) -> Result<ipc::SetKillswitchResponse, String> {
    tracing::info!(target: "status", ?lockdown, ?lan_lockdown, "killswitch change requested");
    let resp = on_socket(move |p| ipc::set_killswitch(p, lockdown, lan_lockdown))
        .await
        .map_err(|e| {
            tracing::warn!(target: "status", error = %e, "killswitch change failed");
            command_error(e)
        })?;
    match polling_state.lock() {
        Ok(guard) => guard.trigger.notify_one(),
        Err(e) => {
            tracing::warn!(target: "status", error = %e, "cannot trigger status poll after killswitch change")
        }
    }
    Ok(resp)
}

/// Points the daemon's user probe session at `id`; results arrive through the status poll.
#[tauri::command]
pub async fn probe(id: String) -> Result<ipc::ProbeResponse, String> {
    tracing::info!(target: "status", destination = %id, "probe requested");
    on_socket(move |p| ipc::probe(p, id.into()))
        .await
        .map_err(|e| {
            tracing::warn!(target: "status", error = %e, "probe failed");
            e.to_string()
        })
}

/// Closes the daemon's user probe; the connection's own probe stays.
#[tauri::command]
pub async fn unprobe() -> Result<ipc::UnprobeResponse, String> {
    tracing::info!(target: "status", "unprobe requested");
    on_socket(ipc::unprobe).await.map_err(|e| {
        tracing::warn!(target: "status", error = %e, "unprobe failed");
        e.to_string()
    })
}

/// One-shot check of `id`; the daemon answers at once and reports the result under the destination.
#[tauri::command]
pub async fn quick_probe(id: String) -> Result<ipc::QuickProbeResponse, String> {
    tracing::info!(target: "status", destination = %id, "quick probe requested");
    on_socket(move |p| ipc::quick_probe(p, id.into()))
        .await
        .map_err(|e| {
            tracing::warn!(target: "status", error = %e, "quick probe failed");
            e.to_string()
        })
}

/// Caps the status poll at STATUS_POLL_FAST while the frontend waits on quick-probe results.
#[tauri::command]
pub fn set_status_poll_fast(
    fast: bool,
    polling_state: State<'_, Mutex<StatusPollingHandle>>,
) -> Result<(), String> {
    let guard = polling_state.lock().map_err(|e| e.to_string())?;
    guard.fast.store(fast, Ordering::Relaxed);
    guard.trigger.notify_one();
    Ok(())
}

#[tauri::command]
pub async fn disconnect(
    polling_state: State<'_, Mutex<StatusPollingHandle>>,
) -> Result<ipc::DisconnectResponse, String> {
    tracing::info!(target: "status", "disconnect requested");
    let resp = on_socket(ipc::disconnect).await.map_err(|e| {
        tracing::warn!(target: "status", error = %e, "disconnect failed");
        command_error(e)
    })?;
    match polling_state.lock() {
        Ok(guard) => guard.trigger.notify_one(),
        Err(e) => {
            tracing::warn!(target: "status", error = %e, "cannot trigger status poll after disconnect")
        }
    }
    Ok(resp)
}

async fn query_balance(last_warn: &mut Option<String>) -> Result<Option<BalanceResponse>, String> {
    match on_socket(ipc::balance).await {
        Ok(ipc::BalanceResponse::Available(balances)) => {
            if last_warn.take().is_some() {
                tracing::info!(target: "balance", "balance query recovered");
            }
            Ok(Some((*balances).into()))
        }
        Ok(ipc::BalanceResponse::Unavailable { reason }) => {
            warn_on_change(last_warn, format!("daemon balance query failed: {reason}"));
            Ok(None)
        }
        // worker up/down recovery is the status loop's story; stay quiet here
        Err(CallError::Service(ServiceError::WorkerOffline | ServiceError::WorkerRestarting)) => {
            Ok(None)
        }
        Err(e) => {
            warn_on_change(last_warn, format!("balance query failed: {e}"));
            Err(e.to_string())
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(unexpected_cfgs)]
#[tauri::command]
pub async fn set_app_icon(app: AppHandle, icon_name: String) -> Result<(), String> {
    use dispatch::Queue;
    use std::sync::mpsc;

    let icon_data = app
        .state::<icons::IconCache>()
        .app_icon_bytes(&icon_name)
        .ok_or_else(|| format!("Invalid icon name: {icon_name}"))?;

    spawn_blocking(move || {
        let (tx, rx) = mpsc::channel();

        Queue::main().exec_async(move || unsafe {
            use objc::runtime::Object;

            type ObjcObjectPtr = *mut Object;

            let result = (|| {
                let app: ObjcObjectPtr = msg_send![class!(NSApplication), sharedApplication];
                if app.is_null() {
                    return Err("Failed to get NSApplication".to_string());
                }

                let data_alloc: ObjcObjectPtr = msg_send![class!(NSData), alloc];
                let data: ObjcObjectPtr = msg_send![
                    data_alloc,
                    initWithBytes: icon_data.as_ptr() as *const std::os::raw::c_void
                    length: icon_data.len() as u64
                ];

                if data.is_null() {
                    return Err("Failed to create NSData".to_string());
                }

                let app_icon_alloc: ObjcObjectPtr = msg_send![class!(NSImage), alloc];
                let app_icon: ObjcObjectPtr = msg_send![app_icon_alloc, initWithData: data];
                if app_icon.is_null() {
                    return Err("Failed to create NSImage from data".to_string());
                }

                let _: () = msg_send![app, setApplicationIconImage: app_icon];

                Ok(())
            })();

            let _ = tx.send(result);
        });

        rx.recv()
            .map_err(|e| format!("Failed to receive result from main thread: {}", e))?
    })
    .await
    .map_err(|e| format!("set_app_icon: blocking task panicked: {e}"))?
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn set_app_icon(app: AppHandle, icon_name: String) -> Result<(), String> {
    let image = app
        .state::<icons::IconCache>()
        .app_icon_image(&icon_name)
        .ok_or_else(|| format!("Invalid icon name: {icon_name}"))?;

    let mut errors = Vec::new();

    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = window.set_icon(image) {
            errors.push(format!("Failed to set main window icon: {e}"));
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

/// Routes frontend log lines into the app log file alongside Rust events.
#[tauri::command]
pub fn log_from_frontend(webview: tauri::Webview, level: String, message: String) {
    let origin = webview.label();
    match level.as_str() {
        "error" => tracing::error!(target: "frontend", origin, "{message}"),
        "warn" => tracing::warn!(target: "frontend", origin, "{message}"),
        "debug" => tracing::debug!(target: "frontend", origin, "{message}"),
        "info" => tracing::info!(target: "frontend", origin, "{message}"),
        other => tracing::info!(target: "frontend", origin, level = other, "{message}"),
    }
}

/// Like `io::copy`, but a read error ends the copy as `Ok(Some(e))`; only write errors fail.
// A gz caught mid-rotation is truncated; it must not cost the user the whole bundle.
fn copy_until_read_error<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
) -> io::Result<Option<io::Error>> {
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => return Ok(None),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Ok(Some(e)),
        };
        writer.write_all(&buf[..n])?;
    }
}

// The uploader accepts only one zstd frame of plain text — hence concatenation, not an archive.
fn write_log_section<W: Write>(
    encoder: &mut Encoder<'_, W>,
    title: &str,
    path: &Path,
) -> Result<(), String> {
    // Bundles get shared with support, so name the source file without its absolute path.
    let source = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown");
    writeln!(encoder, "===== {title} ({source}) =====")
        .map_err(|e| format!("Failed to write section header: {e}"))?;
    match File::open(path) {
        Ok(file) => {
            // newsyslog and logrotate gzip the rotated daemon logs.
            let is_gzipped = path.extension().is_some_and(|ext| ext == "gz");
            let mut reader: Box<dyn Read> = if is_gzipped {
                Box::new(GzDecoder::new(BufReader::new(file)))
            } else {
                Box::new(BufReader::new(file))
            };
            let read_error = copy_until_read_error(&mut reader, encoder)
                .map_err(|e| format!("Failed to compress {title}: {e}"))?;
            if let Some(e) = read_error {
                tracing::warn!(target: "export", path = %path.display(), error = %e, "log source truncated");
                writeln!(encoder, "\n<truncated: {e}>")
                    .map_err(|e| format!("Failed to write section note: {e}"))?;
            }
        }
        Err(e) => {
            tracing::warn!(target: "export", path = %path.display(), error = %e, "log source unreadable");
            writeln!(encoder, "<unreadable: {e}>")
                .map_err(|e| format!("Failed to write section note: {e}"))?;
        }
    }
    writeln!(encoder).map_err(|e| format!("Failed to write section footer: {e}"))
}

// The uploader UTF-8-checks only the first 100 bytes, so a multi-byte character cut at that
// boundary gets the bundle rejected; an ASCII preamble keeps user text and logs past it.
const LOG_BUNDLE_PREAMBLE: &str = "===== Gnosis VPN log bundle =====\n\
    Sections: system info, gnosis_vpn-app logs, gnosisvpn daemon logs, \
    gnosisvpn worker logs, gnosisvpn updater logs.\n\n";

struct LogBundleSources {
    system: SystemInfo,
    package_version: Option<String>,
    app_logs: Vec<PathBuf>,
    /// Live log first, then the rotated ones newest first.
    daemon_logs: Vec<PathBuf>,
    /// Newest first; empty for a non-owner, whom the daemon tells no log dir.
    worker_logs: Vec<PathBuf>,
    /// Empty off macOS and before the first driven update.
    updater_logs: Vec<PathBuf>,
}

fn write_log_bundle<W: Write>(writer: W, sources: &LogBundleSources) -> Result<W, String> {
    let mut encoder =
        Encoder::new(writer, 5).map_err(|e| format!("Failed to create zstd encoder: {e}"))?;
    encoder
        .write_all(LOG_BUNDLE_PREAMBLE.as_bytes())
        .map_err(|e| format!("Failed to write bundle preamble: {e}"))?;
    // Same lines as the Environment field of the bug-report discussion prefill.
    writeln!(
        encoder,
        "===== system info =====\n\
         Gnosis VPN package version: {}\n\
         OS: {} ({})\n\
         Distribution: {}\n",
        sources.package_version.as_deref().unwrap_or("unknown"),
        sources.system.os,
        sources.system.arch,
        sources.system.distribution.as_deref().unwrap_or("unknown"),
    )
    .map_err(|e| format!("Failed to write system info: {e}"))?;
    for path in &sources.app_logs {
        write_log_section(&mut encoder, "gnosis_vpn-app log", path)?;
    }
    if sources.daemon_logs.is_empty() {
        writeln!(encoder, "===== gnosisvpn daemon log (unavailable) =====")
            .map_err(|e| format!("Failed to write section header: {e}"))?;
    }
    for path in &sources.daemon_logs {
        write_log_section(&mut encoder, "gnosisvpn daemon log", path)?;
    }
    if sources.worker_logs.is_empty() {
        writeln!(encoder, "===== gnosisvpn worker log (unavailable) =====")
            .map_err(|e| format!("Failed to write section header: {e}"))?;
    }
    for path in &sources.worker_logs {
        write_log_section(&mut encoder, "gnosisvpn worker log", path)?;
    }
    for path in &sources.updater_logs {
        write_log_section(&mut encoder, "gnosisvpn updater log", path)?;
    }
    encoder
        .finish()
        .map_err(|e| format!("Failed to finalize compression: {e}"))
}

/// `gnosis_vpn-update update` runs as root and logs here; the pkg kills the app mid-install, so its stderr never reaches us.
#[cfg(target_os = "macos")]
fn updater_log_files() -> Vec<PathBuf> {
    let live = Path::new("/Library/Logs/GnosisVPN/updates.log");
    if live.exists() {
        daemon_log_files(live)
    } else {
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
fn updater_log_files() -> Vec<PathBuf> {
    Vec::new()
}

/// The daily-rolled `worker.log.YYYY-MM-DD` files, newest first, capped like the app's own logs.
fn worker_log_files(dir: &Path) -> Vec<PathBuf> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            tracing::warn!(target: "export", dir = %dir.display(), error = %e, "cannot read worker log dir");
            return Vec::new();
        }
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("worker.log"))
        })
        .collect();
    // The date suffix sorts chronologically, so reverse order is newest first.
    files.sort_by(|a, b| b.cmp(a));
    files.truncate(MAX_WORKER_LOG_FILES);
    files
}

/// The live daemon log, then its rotated `<name>.N` / `<name>.N.gz` siblings with the newest (lowest N) first.
fn daemon_log_files(log_file: &Path) -> Vec<PathBuf> {
    let mut files = vec![log_file.to_path_buf()];
    let (Some(dir), Some(name)) = (
        log_file.parent(),
        log_file.file_name().and_then(|n| n.to_str()),
    ) else {
        return files;
    };
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            tracing::warn!(target: "export", dir = %dir.display(), error = %e, "cannot read daemon log dir");
            return files;
        }
    };
    let rotated_prefix = format!("{name}.");
    let mut rotated: Vec<(u32, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let file_name = entry.file_name().into_string().ok()?;
            let suffix = file_name.strip_prefix(&rotated_prefix)?;
            let number = suffix.strip_suffix(".gz").unwrap_or(suffix).parse().ok()?;
            Some((number, entry.path()))
        })
        .collect();
    // Numeric, not lexical: `.10` must come after `.2`.
    rotated.sort_by_key(|(number, _)| *number);
    files.extend(rotated.into_iter().map(|(_, path)| path));
    files
}

async fn collect_log_sources(app: &AppHandle) -> LogBundleSources {
    let app_logs = crate::logging::log_dir(app)
        .map(|dir| crate::logging::log_files(&dir))
        .unwrap_or_default();
    // Asked afresh: the cached info predates StartClient, when no worker (and no log dir) existed yet.
    let cached_info = app.state::<AppStateCache>().service_info.borrow().clone();
    let info = match on_socket(ipc::info).await {
        Ok(info) => Some(info),
        Err(e) => {
            tracing::warn!(target: "export", error = ?e, "daemon info unavailable, using cached");
            cached_info
        }
    };
    let (daemon_log, daemon_package_version, worker_log_dir) = info
        .map(|info| (info.log_file, info.package_version, info.worker_log_dir))
        .unwrap_or_default();
    let daemon_logs = daemon_log
        .map(|file| daemon_log_files(&file))
        .unwrap_or_default();
    let worker_logs = worker_log_dir
        .map(|dir| worker_log_files(&dir))
        .unwrap_or_default();
    let updater_logs = updater_log_files();
    // Toolkit first, daemon as fallback: the order the frontend resolves the package version in.
    let package_version = toolkit::version()
        .await
        .ok()
        .and_then(|info| info.package_version)
        .or(daemon_package_version);
    tracing::info!(
        target: "export",
        app_log_files = app_logs.len(),
        daemon_log_files = daemon_logs.len(),
        worker_log_files = worker_logs.len(),
        updater_log_files = updater_logs.len(),
        "collected log sources",
    );
    LogBundleSources {
        system: get_system_info().await,
        package_version,
        app_logs,
        daemon_logs,
        worker_logs,
        updater_logs,
    }
}

/// Exports app + daemon logs as one uploader-compatible `.zst`; sources are never caller-supplied.
#[tauri::command]
pub async fn export_logs(app: AppHandle, dest_path: String) -> Result<String, String> {
    tracing::info!(target: "export", dest = %dest_path, "exporting logs");
    let result = export_logs_inner(app, dest_path).await;
    match &result {
        Ok(written) => tracing::info!(target: "export", path = %written, "log export finished"),
        Err(e) => tracing::warn!(target: "export", error = %e, "log export failed"),
    }
    result
}

/// Returns the path actually written, which may differ from `dest_path` by a `.zst` suffix.
async fn export_logs_inner(app: AppHandle, dest_path: String) -> Result<String, String> {
    let dest_path_buf = PathBuf::from(dest_path);
    let dest_parent = dest_path_buf
        .parent()
        .ok_or_else(|| "Destination path must include a parent directory".to_string())?;
    let dest_dir = dest_parent
        .canonicalize()
        .map_err(|e| format!("Cannot resolve destination directory: {e}"))?;
    let dest_file_name = dest_path_buf
        .file_name()
        .ok_or_else(|| "Destination path must include a file name".to_string())?;
    let dest_file_raw = dest_dir.join(dest_file_name);
    // The uploader regex-checks for a `.zst` filename, so repair a name the user stripped.
    let dest_file = if dest_file_raw.extension().and_then(|e| e.to_str()) == Some("zst") {
        dest_file_raw
    } else {
        dest_file_raw.with_added_extension("zst")
    };
    let written = dest_file.display().to_string();

    let sources = collect_log_sources(&app).await;

    spawn_blocking(move || -> Result<(), String> {
        let output_file =
            File::create(dest_file).map_err(|e| format!("Failed to create output file: {e}"))?;
        write_log_bundle(&output_file, &sources)?;
        Ok(())
    })
    .await
    .map_err(|e| format!("export_logs: blocking task panicked: {e}"))??;

    Ok(written)
}

pub async fn stop_client() -> Result<(), String> {
    on_socket(ipc::stop_client)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct CachedState {
    pub status: Result<NamedStatus, String>,
    pub balance: Result<BalanceResponse, String>,
    pub service_info: Option<ipc::InfoResponse>,
}

fn flatten_cached<T>(v: Option<Result<Option<T>, String>>) -> Result<T, String> {
    match v {
        None | Some(Ok(None)) => Err("not available".to_string()),
        Some(Ok(Some(inner))) => Ok(inner),
        Some(Err(e)) => Err(e),
    }
}

#[tauri::command]
pub fn get_cached_state(cache: State<'_, AppStateCache>) -> CachedState {
    CachedState {
        status: flatten_cached(cache.status.borrow().clone()),
        balance: flatten_cached(cache.balance.borrow().clone()),
        service_info: cache.service_info.borrow().clone(),
    }
}

// A window opening later hydrates from the cache, so it must hold every answer the event carried.
fn publish_status(app: &AppHandle, answer: Result<Option<NamedStatus>, String>) {
    app.state::<AppStateCache>()
        .status
        .send_replace(Some(answer.clone()));
    let _ = app.emit("status", answer);
}

/// The tray's state for a status answer; `None` leaves the tray as it is.
fn tray_connection_state(answer: &Result<Option<NamedStatus>, String>) -> Option<ConnectionState> {
    match answer {
        Ok(Some(status)) => Some(status.into()),
        Err(e) if e == SERVICE_NOT_RUNNING_ERROR => Some(ConnectionState::ServiceNotRunning),
        Err(e) if e == IN_USE_BY_OTHER_USER_ERROR => Some(ConnectionState::InUseByOtherUser),
        _ => None,
    }
}

/// Repaints the dock/tray icons from the cached status and balance, so each poll redraws on its own answer.
async fn redraw_icons(app: &AppHandle) {
    let cache = app.state::<AppStateCache>();
    let (conn_state, funds) = {
        let status = cache.status.borrow();
        let Some(conn_state) = status.as_ref().and_then(tray_connection_state) else {
            return;
        };
        // Without a run mode the daemon is gone and the icon ignores funds.
        let funds = match status.as_ref() {
            Some(Ok(Some(named))) => {
                let balance = cache.balance.borrow();
                let balance = balance
                    .as_ref()
                    .and_then(|res| res.as_ref().ok())
                    .and_then(Option::as_ref);
                Some(icons::funds_level(&named.status.run_mode, balance))
            }
            _ => None,
        };
        (conn_state, funds)
    };
    let level = funds.unwrap_or(icons::FundsLevel::Sufficient);

    let icon_state = app.state::<Arc<Mutex<icons::IconState>>>();
    let new_dock_icon = match icon_state.lock() {
        Ok(mut guard) => {
            if funds.is_some() && guard.funds_level != Some(level) {
                tracing::info!(target: "status", level = ?level, "funds level changed");
            }
            guard.apply_status(&conn_state, level)
        }
        Err(e) => {
            tracing::warn!(target: "status", error = %e, "failed to lock icon state");
            None
        }
    };

    // during animation, the heartbeat logic owns app and tray icon changes
    if !icons::is_animating_state(&conn_state) {
        icons::update_tray_icon(app, &app.state::<TrayIconState>(), &conn_state, level);

        if let Some(icon_name) = new_dock_icon {
            if let Err(e) = set_app_icon(app.clone(), icon_name).await {
                tracing::warn!(target: "status", error = %e, "failed to set app icon");
            }
        }
    }
}

/// Tray text and quit label follow the polled state; `last_conn_state` only gates the log line.
fn reflect_state_in_tray(
    app: &AppHandle,
    conn_state: &ConnectionState,
    last_conn_state: &mut Option<String>,
) {
    let state_label = conn_state.to_string();
    if last_conn_state.as_deref() != Some(state_label.as_str()) {
        tracing::info!(
            target: "status",
            from = last_conn_state.as_deref().unwrap_or("<startup>"),
            to = %state_label,
            "connection state changed",
        );
        *last_conn_state = Some(state_label);
    }

    let status_item = app.state::<tray::TrayStatusItem>();
    if let Ok(guard) = status_item.0.lock() {
        let _ = guard.set_text(conn_state.tray_text());
    };

    // A failed worker's block holds a connect that Quit's disconnect ends; lockdown's outlives Quit.
    let live = matches!(
        conn_state,
        ConnectionState::Connected { .. }
            | ConnectionState::Connecting(_)
            | ConnectionState::Reconnecting(_)
            | ConnectionState::Blocked(BlockedBy::WorkerFailed | BlockedBy::StateUnreadable)
    );
    let quit_label = tray::quit_label(live);
    let quit_item = app.state::<tray::TrayQuitItem>();
    if let Ok(guard) = quit_item.0.lock() {
        let _ = guard.set_text(quit_label);
    };
    #[cfg(target_os = "macos")]
    if let Some(app_menu_quit) = app.try_state::<tray::AppMenuQuitItem>() {
        if let Ok(guard) = app_menu_quit.0.lock() {
            let _ = guard.set_text(quit_label);
        }
    }
}

/// Every in-app quit (Ctrl+Q, the Settings row) takes the same path as tray Quit.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    tracing::info!(target: "window", "quit requested from the window");
    crate::quit::request(&app);
}

/// Ctrl+W: hides like the close button.
#[tauri::command]
pub fn hide_window(app: AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        tracing::warn!(target: "window", "main window missing, cannot hide it");
        return;
    };
    tracing::info!(target: "window", "main window hide requested, hiding to tray");
    crate::hide_main_window(&app, &window);
}

/// False only on Linux without a StatusNotifierItem host, where the window must offer Quit.
#[tauri::command]
pub async fn has_tray_host() -> bool {
    tokio::task::spawn_blocking(crate::platform::tray_host_present)
        .await
        .unwrap_or(true)
}

fn main_window_visible(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true))
}

async fn spawn_polling_tasks(app_handle: AppHandle) -> Result<(), String> {
    let polling_state = app_handle.state::<Mutex<StatusPollingHandle>>();
    let bal_polling_state = app_handle.state::<Mutex<BalancePollingHandle>>();

    let prev_handle = {
        let mut guard = polling_state.lock().map_err(|e| e.to_string())?;
        guard.cancel.cancel();
        guard.cancel = CancellationToken::new();
        guard.handle.take()
    };
    if let Some(handle) = prev_handle {
        let _ = handle.await;
    }

    let prev_bal_handle = {
        let mut guard = bal_polling_state.lock().map_err(|e| e.to_string())?;
        guard.cancel.cancel();
        guard.cancel = CancellationToken::new();
        guard.handle.take()
    };
    if let Some(handle) = prev_bal_handle {
        let _ = handle.await;
    }

    let (cancel, trigger, fast) = {
        let guard = polling_state.lock().map_err(|e| e.to_string())?;
        (
            guard.cancel.clone(),
            guard.trigger.clone(),
            guard.fast.clone(),
        )
    };
    let (bal_cancel, bal_trigger) = {
        let guard = bal_polling_state.lock().map_err(|e| e.to_string())?;
        (guard.cancel.clone(), guard.trigger.clone())
    };

    let app = app_handle.clone();
    let join_handle = tauri::async_runtime::spawn(async move {
        let tick_timeout = time::sleep(Duration::ZERO);
        tokio::pin!(tick_timeout);
        let mut last_conn_state: Option<String> = None;
        let mut last_status_warn: Option<String> = None;
        let mut last_restart_warn: Option<String> = None;
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    tracing::info!(target: "status", "status polling cancelled");
                    break PollingExit::Cancelled;
                }
                _ = trigger.notified() => {
                    tick_timeout.as_mut().reset(Instant::now());
                }
                _ = tick_timeout.as_mut() => {
                    let StatusPoll { delay, needs_reinit, answer } =
                        query_status(main_window_visible(&app)).await;
                    let restart_worker = matches!(
                        &answer,
                        Some(Ok(Some(named))) if worker_needs_restart(&named.status)
                    );
                    let delay = if fast.load(Ordering::Relaxed) {
                        delay.min(STATUS_POLL_FAST)
                    } else {
                        delay
                    };
                    tick_timeout.as_mut().reset(Instant::now() + delay);
                    if let Some(result) = answer {
                        if let Err(ref e) = result {
                            warn_on_change(&mut last_status_warn, format!("status query failed: {e}"));
                        }
                        let run_mode = match &result {
                            Ok(Some(named)) => Some(&named.status.run_mode),
                            _ => None,
                        };
                        if run_mode.is_some() && last_status_warn.take().is_some() {
                            tracing::info!(target: "status", "status query recovered");
                        }
                        if let Some(conn_state) = tray_connection_state(&result) {
                            reflect_state_in_tray(&app, &conn_state, &mut last_conn_state);
                        }
                        publish_status(&app, result);
                        redraw_icons(&app).await;
                    }
                    if needs_reinit {
                        tracing::warn!(target: "status", "daemon worker offline, restarting initialization");
                        break PollingExit::NeedsReinit;
                    }
                    // Paced by the 5 s not-running poll; polling stays up so the failure keeps rendering.
                    if restart_worker {
                        match start_client_worker(Duration::from_secs(10)).await {
                            Ok(WorkerStart::Ready) => {
                                last_restart_warn = None;
                                tracing::info!(target: "status", "client worker restarted after a failure");
                            }
                            Ok(WorkerStart::Refused(e)) | Err(e) => warn_on_change(
                                &mut last_restart_warn,
                                format!("client worker still failing: {e}"),
                            ),
                        }
                    }
                }
            }
        }
    });

    {
        let mut guard = polling_state.lock().map_err(|e| e.to_string())?;
        guard.handle = Some(join_handle);
    }

    let app_bal = app_handle.clone();
    let bal_join_handle = tauri::async_runtime::spawn(async move {
        let tick_timeout = time::sleep(Duration::ZERO);
        tokio::pin!(tick_timeout);
        let mut last_warn: Option<String> = None;
        let mut last_poll = Instant::now();
        loop {
            tokio::select! {
                _ = bal_cancel.cancelled() => {
                    tracing::info!(target: "balance", "balance polling cancelled");
                    break;
                }
                // Focused again: catch up from the hidden cadence; a no-op while visible.
                _ = bal_trigger.notified() => {
                    let due = (last_poll + BALANCE_POLL).max(Instant::now());
                    if due < tick_timeout.deadline() {
                        tick_timeout.as_mut().reset(due);
                    }
                }
                _ = tick_timeout.as_mut() => {
                    let result = query_balance(&mut last_warn).await;
                    last_poll = Instant::now();
                    // Failures retry fast even hidden, so the tray's funds level fills soon after startup.
                    let has_balance = matches!(result, Ok(Some(_)));
                    let is_hidden = !main_window_visible(&app_bal);
                    let delay = if has_balance && is_hidden { BALANCE_POLL_HIDDEN } else { BALANCE_POLL };
                    tick_timeout.as_mut().reset(last_poll + delay);
                    app_bal.state::<AppStateCache>().balance.send_replace(Some(result.clone()));
                    let _ = app_bal.emit("balance", result);
                    redraw_icons(&app_bal).await;
                }
            }
        }
    });

    {
        let mut guard = bal_polling_state.lock().map_err(|e| e.to_string())?;
        guard.handle = Some(bal_join_handle);
    }

    Ok(())
}

pub async fn run_initialization_loop(app: AppHandle) {
    const RETRY_DELAY: Duration = Duration::from_secs(5);
    let mut last_warn: Option<String> = None;
    let mut last_conn_state: Option<String> = None;
    loop {
        let info = match on_socket(ipc::info).await {
            Ok(i) => i,
            // Socket absent: installed but not started, which gets its own screen instead of the critical one.
            Err(CallError::ServiceNotRunning) => {
                warn_on_change(&mut last_warn, "service not running, retrying".to_string());
                reflect_state_in_tray(
                    &app,
                    &ConnectionState::ServiceNotRunning,
                    &mut last_conn_state,
                );
                publish_status(&app, Err(SERVICE_NOT_RUNNING_ERROR.to_string()));
                redraw_icons(&app).await;
                time::sleep(RETRY_DELAY).await;
                continue;
            }
            // A daemon of another protocol version answers every request this way.
            Err(CallError::Service(ServiceError::ProtocolMismatch { service })) => {
                warn_on_change(
                    &mut last_warn,
                    format!(
                        "incompatible daemon protocol: {service} (app speaks {})",
                        ipc::PROTOCOL_VERSION
                    ),
                );
                publish_status(
                    &app,
                    Err(format!(
                        "Incompatible service version: protocol {service}, app protocol {}. \
                         If you just updated, please restart the app.",
                        ipc::PROTOCOL_VERSION
                    )),
                );
                time::sleep(RETRY_DELAY).await;
                continue;
            }
            Err(e) => {
                warn_on_change(&mut last_warn, format!("daemon unreachable, retrying: {e}"));
                publish_status(&app, Err(format!("Failed to get service info: {e}")));
                time::sleep(RETRY_DELAY).await;
                continue;
            }
        };

        // Before the worker starts, so it starts in the saved mode instead of restarting into it.
        // The service forgets the mode when it restarts; normal mode is the safe fallback.
        let mode = requested_mode(app.state::<SettingsStore>().current().bootstrap_mode);
        match on_socket(move |p| ipc::set_mode(p, mode)).await {
            Ok(ipc::SetModeResponse::Unavailable) => {
                tracing::info!(
                    ?mode,
                    "service has no bootstrap node set - running normal mode"
                )
            }
            Ok(_) => {}
            Err(CallError::Service(ServiceError::StateNotSaved { reason })) => {
                tracing::warn!(%reason, ?mode, "service mode set but not saved")
            }
            Err(e) => tracing::warn!(error = %e, ?mode, "cannot set the service mode"),
        }

        let start = start_client_worker(Duration::from_secs(10)).await;
        // A failed worker's block renders from Status; the poll loop keeps sending StartClient.
        let refused_after_failure = match &start {
            Ok(WorkerStart::Refused(_)) => {
                matches!(on_socket(ipc::status).await, Ok(status) if worker_failure_blocks(&status))
            }
            _ => false,
        };
        match start {
            Ok(WorkerStart::Ready) => {}
            Ok(WorkerStart::Refused(reason)) if refused_after_failure => warn_on_change(
                &mut last_warn,
                format!("client worker failed, polling its status: {reason}"),
            ),
            Ok(WorkerStart::Refused(e)) | Err(e) => {
                warn_on_change(
                    &mut last_warn,
                    format!("failed to start client worker: {e}"),
                );
                publish_status(&app, Err(format!("Failed to start client worker: {e}")));
                time::sleep(RETRY_DELAY).await;
                continue;
            }
        }

        if let Err(e) = spawn_polling_tasks(app.clone()).await {
            warn_on_change(&mut last_warn, format!("failed to start polling: {e}"));
            publish_status(&app, Err(format!("Failed to start polling: {e}")));
            time::sleep(RETRY_DELAY).await;
            continue;
        }

        last_warn = None;
        tracing::info!(
            daemon_version = %info.version,
            daemon_log_file = ?info.log_file,
            "initialized",
        );
        let _ = app.emit("service_info", &info);
        app.state::<AppStateCache>()
            .service_info
            .send_replace(Some(info));

        let handle = match app.state::<Mutex<StatusPollingHandle>>().lock() {
            Ok(mut g) => g.handle.take(),
            Err(e) => {
                tracing::error!(error = %e, "status polling handle lock poisoned");
                None
            }
        };

        let exit = if let Some(h) = handle {
            h.await.unwrap_or_else(|e| {
                tracing::error!(error = %e, "status polling task panicked");
                PollingExit::Cancelled
            })
        } else {
            PollingExit::Cancelled
        };

        if matches!(exit, PollingExit::Cancelled) {
            tracing::info!("initialization loop stopped");
            break;
        }
    }
}

/// The outcome of one status poll.
struct StatusPoll {
    /// How long to wait before polling again.
    delay: Duration,
    /// Whether the worker is gone and initialization has to run again.
    needs_reinit: bool,
    /// What to hand the frontend - `None` while the worker is bouncing and has nothing to report.
    answer: Option<Result<Option<NamedStatus>, String>>,
}

async fn query_status(is_visible: bool) -> StatusPoll {
    classify_status_response(on_socket(ipc::status).await, is_visible)
}

/// Decides whether initialization must restart, when to poll next, and what the frontend is told.
fn classify_status_response(resp: Result<ipc::Status, CallError>, is_visible: bool) -> StatusPoll {
    match resp {
        Ok(status) => {
            if matches!(status.run_mode, ipc::RunMode::NotRunning) {
                // A failed worker is restarted from the poll loop, which keeps rendering the failure.
                let needs_reinit = !worker_needs_restart(&status);
                return StatusPoll {
                    delay: Duration::from_secs(5),
                    needs_reinit,
                    answer: Some(Ok(Some(status.into()))),
                };
            }

            // A reconnect with no phase can last indefinitely; only poll fast for real progress.
            let is_in_transition = matches!(
                status.connection,
                ipc::Connection::Connecting { .. }
                    | ipc::Connection::Reconnecting { phase: Some(_), .. }
            );
            let is_connected = matches!(status.connection, ipc::Connection::Connected { .. });
            let delay = if is_in_transition {
                Duration::from_millis(222)
            } else if is_connected && is_visible {
                STATUS_POLL_CONNECTED
            } else {
                STATUS_POLL_IDLE
            };
            StatusPoll {
                delay,
                needs_reinit: false,
                answer: Some(Ok(Some(status.into()))),
            }
        }
        // Restart already under way - reporting it would flash the critical error screen.
        Err(CallError::Service(ServiceError::WorkerRestarting)) => StatusPoll {
            delay: Duration::from_millis(222),
            needs_reinit: false,
            answer: None,
        },
        Err(CallError::Service(ServiceError::WorkerOffline)) => StatusPoll {
            delay: Duration::from_secs(5),
            needs_reinit: true,
            answer: None,
        },
        // The owner's worker is alive, nothing to restart; the frontend shows its own in-use state.
        Err(CallError::Service(ServiceError::InUseByOtherUser)) => StatusPoll {
            delay: Duration::from_secs(5),
            needs_reinit: false,
            answer: Some(Err(IN_USE_BY_OTHER_USER_ERROR.to_string())),
        },
        // Same screen as at startup: the service stopped underneath a running app.
        Err(CallError::ServiceNotRunning) => StatusPoll {
            delay: STATUS_POLL_IDLE,
            needs_reinit: false,
            answer: Some(Err(SERVICE_NOT_RUNNING_ERROR.to_string())),
        },
        // A daemon swapped for another protocol version needs the version check of initialization.
        Err(CallError::Service(ServiceError::ProtocolMismatch { .. })) => StatusPoll {
            delay: Duration::from_secs(5),
            needs_reinit: true,
            answer: Some(Ok(None)),
        },
        Err(e) => StatusPoll {
            delay: STATUS_POLL_IDLE,
            needs_reinit: false,
            answer: Some(Err(e.to_string())),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connected_status() -> ipc::Status {
        ipc::Status {
            run_mode: ipc::RunMode::Shutdown,
            destinations: vec![],
            target: Some("x".into()),
            connection: ipc::Connection::Connected {
                destination: "x".into(),
                since: std::time::SystemTime::UNIX_EPOCH,
                tunnel_ping_rtt: None,
                stall: None,
                pix: None,
            },
            disconnecting: vec![],
            probes: Vec::new(),
            pix_chunk_bytes: None,
            pix_price_per_byte: ipc::Balance::zero(),
            recent: vec![],
            mode: ipc::Mode::Normal,
            bootstrap_available: false,
            other_vpns: vec![],
            killswitch: ipc::KillswitchStatus::default(),
        }
    }

    #[test]
    fn connected_polls_every_second_while_the_window_shows() {
        let poll = classify_status_response(Ok(connected_status()), true);

        assert_eq!(poll.delay, STATUS_POLL_CONNECTED);
    }

    #[test]
    fn connected_polls_slowly_for_the_tray_alone() {
        let poll = classify_status_response(Ok(connected_status()), false);

        assert_eq!(poll.delay, STATUS_POLL_IDLE);
    }

    // A routine worker bounce must not drop the app onto the critical error screen.
    #[test]
    fn worker_restarting_is_not_reported_as_an_error() {
        let poll = classify_status_response(
            Err(CallError::Service(ServiceError::WorkerRestarting)),
            true,
        );

        assert!(
            poll.answer.is_none(),
            "nothing to report while the worker bounces"
        );
        assert!(!poll.needs_reinit, "the worker comes back on its own");
        assert!(
            poll.delay < Duration::from_secs(1),
            "retry before the UI can go stale"
        );
    }

    // Every owner hand-over goes through WorkerOffline; an empty event would flash the critical screen.
    #[test]
    fn worker_offline_restarts_initialization() {
        let poll =
            classify_status_response(Err(CallError::Service(ServiceError::WorkerOffline)), true);

        assert!(poll.needs_reinit);
        assert!(
            poll.answer.is_none(),
            "nothing to report, reinit says it all"
        );
    }

    #[test]
    fn genuinely_unexpected_responses_still_surface_as_errors() {
        let poll = classify_status_response(
            Err(CallError::Service(ServiceError::InvalidRequest {
                reason: "unknown request".to_string(),
            })),
            true,
        );

        assert!(matches!(poll.answer, Some(Err(_))));
    }

    #[test]
    fn in_use_by_other_user_is_its_own_status_answer() {
        let poll = classify_status_response(
            Err(CallError::Service(ServiceError::InUseByOtherUser)),
            true,
        );

        assert!(
            !poll.needs_reinit,
            "the owner's worker is alive, nothing to restart"
        );
        let Some(answer) = poll.answer else {
            panic!("expected an answer for the frontend");
        };
        assert!(matches!(
            tray_connection_state(&answer),
            Some(ConnectionState::InUseByOtherUser)
        ));
    }

    #[test]
    fn service_not_running_is_its_own_tray_state() {
        let poll = classify_status_response(Err(CallError::ServiceNotRunning), true);

        let Some(answer) = poll.answer else {
            panic!("expected an answer for the frontend");
        };
        assert!(matches!(
            tray_connection_state(&answer),
            Some(ConnectionState::ServiceNotRunning)
        ));
    }

    // Other errors have their own screens; the tray keeps the last known state.
    #[test]
    fn other_status_errors_leave_the_tray_alone() {
        assert!(tray_connection_state(&Err("socket timed out".to_string())).is_none());
        assert!(tray_connection_state(&Ok(None)).is_none());
    }

    #[test]
    fn spawn_failed_surfaces_reason() {
        let failed = Ok(ipc::StartClientResponse::SpawnFailed {
            reason: "no home directory for uid 1001".to_string(),
        });
        let Ok(WorkerStart::Refused(reason)) = classify_start_client_response(failed) else {
            panic!("a spawn failure is a refusal");
        };
        assert!(
            reason.contains("no home directory for uid 1001"),
            "{reason}"
        );

        let in_use = Err(CallError::Service(ServiceError::InUseByOtherUser));
        assert_eq!(
            classify_start_client_response(in_use),
            Ok(WorkerStart::Ready)
        );
        assert_eq!(
            classify_start_client_response(Ok(ipc::StartClientResponse::AlreadyRunning)),
            Ok(WorkerStart::Ready)
        );
        let as_root = Err(CallError::Service(ServiceError::RootCannotOwnWorker));
        assert!(classify_start_client_response(as_root).is_err());
    }

    // Root applied the change but its disk did not take it; the frontend words that itself.
    #[test]
    fn an_unsaved_state_reaches_the_frontend_as_its_tag() {
        let wire = serde_json::json!({"type": "state_not_saved", "reason": "disk full"});
        let error: ServiceError = serde_json::from_value(wire).expect("root's error deserializes");
        assert_eq!(
            command_error(CallError::Service(error)),
            STATE_NOT_SAVED_ERROR
        );
    }

    #[test]
    fn other_command_errors_keep_their_text() {
        assert_eq!(
            command_error(CallError::ServiceNotRunning),
            "service not running"
        );
    }

    fn not_running_status(policy: ipc::Policy) -> ipc::Status {
        let mut status = connected_status();
        status.run_mode = ipc::RunMode::NotRunning;
        status.connection = ipc::Connection::Disconnected;
        status.killswitch.policy = policy;
        status
    }

    // The poll loop restarts a failed worker itself, so the failure keeps rendering meanwhile.
    #[test]
    fn a_failed_worker_keeps_polling_and_asks_for_a_restart() {
        let failed = not_running_status(ipc::Policy::Blocked {
            reason: ipc::BlockReason::WorkerFailed {
                cause: ipc::WorkerFailure::DataUnavailable,
            },
        });
        assert!(worker_needs_restart(&failed));
        let poll = classify_status_response(Ok(failed), true);
        assert!(!poll.needs_reinit);
        assert!(matches!(poll.answer, Some(Ok(Some(_)))));
    }

    #[test]
    fn a_stopped_worker_without_a_failure_restarts_initialization() {
        for policy in [
            ipc::Policy::Off,
            ipc::Policy::Blocked {
                reason: ipc::BlockReason::Lockdown,
            },
        ] {
            let status = not_running_status(policy);
            assert!(!worker_needs_restart(&status));
            assert!(classify_status_response(Ok(status), true).needs_reinit);
        }
    }

    #[test]
    fn worker_logs_are_newest_first_and_capped() {
        let dir = std::env::temp_dir().join("gnosis_vpn-app-worker-log-files");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for day in 1..=9 {
            std::fs::write(dir.join(format!("worker.log.2026-10-0{day}")), "x\n").unwrap();
        }
        std::fs::write(dir.join("unrelated.txt"), "x\n").unwrap();

        let files = worker_log_files(&dir);
        let names: Vec<String> = files
            .iter()
            .map(|p| p.file_name().unwrap().to_str().unwrap().to_string())
            .collect();

        assert_eq!(names.len(), MAX_WORKER_LOG_FILES);
        assert_eq!(names[0], "worker.log.2026-10-09");
        assert_eq!(names[MAX_WORKER_LOG_FILES - 1], "worker.log.2026-10-03");
        assert!(worker_log_files(&dir.join("missing")).is_empty());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn daemon_logs_are_live_first_then_rotated_by_number() {
        let dir = std::env::temp_dir().join("gnosis_vpn-app-daemon-log-files");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for name in [
            "gnosisvpn.log",
            "gnosisvpn.log.10.gz",
            "gnosisvpn.log.2.gz",
            "gnosisvpn.log.1",
            "gnosisvpn.log.0.gz",
            "updates.log.0.gz",
            "unrelated.txt",
        ] {
            std::fs::write(dir.join(name), "x\n").unwrap();
        }

        let files = daemon_log_files(&dir.join("gnosisvpn.log"));
        let names: Vec<String> = files
            .iter()
            .map(|p| p.file_name().unwrap().to_str().unwrap().to_string())
            .collect();

        assert_eq!(
            names,
            [
                "gnosisvpn.log",
                "gnosisvpn.log.0.gz",
                "gnosisvpn.log.1",
                "gnosisvpn.log.2.gz",
                "gnosisvpn.log.10.gz",
            ]
        );
        let missing = dir.join("missing").join("gnosisvpn.log");
        assert_eq!(daemon_log_files(&missing), [missing]);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn gzipped_daemon_log_is_decompressed_into_the_bundle() {
        let dir = std::env::temp_dir().join("gnosis_vpn-app-gzipped-daemon-log");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let rotated = dir.join("gnosisvpn.log.0.gz");
        let mut gz = flate2::write::GzEncoder::new(
            File::create(&rotated).unwrap(),
            flate2::Compression::default(),
        );
        gz.write_all(b"root teardown line\n").unwrap();
        gz.finish().unwrap();

        let sources = LogBundleSources {
            daemon_logs: vec![rotated],
            ..test_bundle_sources()
        };
        let bytes = write_log_bundle(Vec::new(), &sources).unwrap();
        let text = String::from_utf8(zstd::decode_all(&bytes[..]).unwrap()).unwrap();

        assert!(text.contains(
            "===== gnosisvpn daemon log (gnosisvpn.log.0.gz) =====\nroot teardown line\n"
        ));
        assert!(!text.contains("daemon log (unavailable)"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn truncated_gz_is_noted_and_the_bundle_continues() {
        let dir = std::env::temp_dir().join("gnosis_vpn-app-truncated-daemon-log");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(b"before the cut\n").unwrap();
        let full = gz.finish().unwrap();
        let truncated = dir.join("gnosisvpn.log.0.gz");
        // Drop the 8-byte gzip trailer, as a file caught mid-compression would.
        std::fs::write(&truncated, &full[..full.len() - 8]).unwrap();
        let older = dir.join("gnosisvpn.log.1");
        std::fs::write(&older, "older line\n").unwrap();

        let sources = LogBundleSources {
            daemon_logs: vec![truncated, older],
            ..test_bundle_sources()
        };
        let bytes = write_log_bundle(Vec::new(), &sources).unwrap();
        let text = String::from_utf8(zstd::decode_all(&bytes[..]).unwrap()).unwrap();

        assert!(text.contains("<truncated:"));
        assert!(text.contains("===== gnosisvpn daemon log (gnosisvpn.log.1) =====\nolder line\n"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    // The list is rewritten by the bump-version workflow; a malformed entry
    // would otherwise only surface as a silent runtime mismatch.
    #[test]
    fn a_daemon_of_another_protocol_restarts_initialization() {
        let poll = classify_status_response(
            Err(CallError::Service(ServiceError::ProtocolMismatch {
                service: ipc::PROTOCOL_VERSION + 1,
            })),
            true,
        );

        assert!(poll.needs_reinit);
    }

    #[test]
    fn write_log_section_names_the_file_without_its_directory() {
        let dir = std::env::temp_dir().join("gnosis_vpn-app-write-log-section");
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("gnosis_vpn-app.2026-09-07.log");
        std::fs::write(&source, "line one\n").unwrap();
        let dest = dir.join("out.zst");

        let out = File::create(&dest).unwrap();
        let mut encoder = Encoder::new(&out, 1).unwrap();
        write_log_section(&mut encoder, "gnosis_vpn-app log", &source).unwrap();
        encoder.finish().unwrap();

        let bytes = std::fs::read(&dest).unwrap();
        let text = String::from_utf8(zstd::decode_all(&bytes[..]).unwrap()).unwrap();

        assert!(text.starts_with("===== gnosis_vpn-app log (gnosis_vpn-app.2026-09-07.log) ====="));
        assert!(!text.contains(dir.to_str().unwrap()));
        assert!(text.contains("line one"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn test_bundle_sources() -> LogBundleSources {
        LogBundleSources {
            system: SystemInfo {
                os: "linux",
                arch: "x86_64",
                distribution: Some("Ubuntu 24.04.3 LTS".to_string()),
            },
            package_version: Some("0.77.0".to_string()),
            app_logs: Vec::new(),
            daemon_logs: Vec::new(),
            worker_logs: Vec::new(),
            updater_logs: Vec::new(),
        }
    }

    #[test]
    fn write_log_bundle_is_a_single_decodable_frame() {
        let dir = std::env::temp_dir().join("gnosis_vpn-app-write-log-bundle");
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("gnosis_vpn-app.2026-09-28.log");
        std::fs::write(&source, "app line\n").unwrap();
        let worker_log = dir.join("worker.log.2026-09-28");
        std::fs::write(&worker_log, "worker line\n").unwrap();

        let updater_log = dir.join("updates.log");
        std::fs::write(&updater_log, "updater line\n").unwrap();

        let sources = LogBundleSources {
            app_logs: vec![source],
            worker_logs: vec![worker_log],
            updater_logs: vec![updater_log],
            ..test_bundle_sources()
        };
        let bytes = write_log_bundle(Vec::new(), &sources).unwrap();
        let text = String::from_utf8(zstd::decode_all(&bytes[..]).unwrap()).unwrap();

        assert_eq!(&bytes[..4], &[0x28, 0xB5, 0x2F, 0xFD]);
        assert!(text.starts_with(LOG_BUNDLE_PREAMBLE));
        assert!(text.contains(
            "===== system info =====\n\
             Gnosis VPN package version: 0.77.0\n\
             OS: linux (x86_64)\n\
             Distribution: Ubuntu 24.04.3 LTS\n"
        ));
        assert!(text.contains("app line"));
        assert!(text.contains("===== gnosisvpn daemon log (unavailable) ====="));
        assert!(
            text.contains(
                "===== gnosisvpn worker log (worker.log.2026-09-28) =====\nworker line\n"
            )
        );
        assert!(!text.contains("worker log (unavailable)"));
        assert!(text.contains("===== gnosisvpn updater log (updates.log) =====\nupdater line\n"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_worker_logs_are_spelled_out() {
        let bytes = write_log_bundle(Vec::new(), &test_bundle_sources()).unwrap();
        let text = String::from_utf8(zstd::decode_all(&bytes[..]).unwrap()).unwrap();

        assert!(text.contains("===== gnosisvpn worker log (unavailable) ====="));
    }

    #[test]
    fn bundle_preamble_covers_the_uploaders_text_sample() {
        assert!(LOG_BUNDLE_PREAMBLE.is_ascii());
        assert!(LOG_BUNDLE_PREAMBLE.len() >= 100);
    }

    #[test]
    fn unknown_system_details_are_spelled_out() {
        let sources = LogBundleSources {
            system: SystemInfo {
                distribution: None,
                ..test_bundle_sources().system
            },
            package_version: None,
            ..test_bundle_sources()
        };
        let bytes = write_log_bundle(Vec::new(), &sources).unwrap();
        let text = String::from_utf8(zstd::decode_all(&bytes[..]).unwrap()).unwrap();

        assert!(text.contains("Gnosis VPN package version: unknown\n"));
        assert!(text.contains("Distribution: unknown\n"));
    }
}
