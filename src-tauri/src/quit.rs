//! The one quit path; it lives in `RunEvent::Exit` because macOS `terminate:` reaches nothing else.

use std::sync::Mutex;

use gnosis_vpn_ipc as ipc;
use tauri::{AppHandle, Manager};

use crate::{
    BalancePollingHandle, HeartbeatHandle, StatusPollingHandle, commands, traffic, update_install,
};

/// A quit the user starts in the app; a session end reaches only the Exit handler, so it never installs.
pub fn request(app: &AppHandle) {
    update_install::arm_install_on_exit(app);
    app.exit(0);
}

/// Runs on the main thread. Never joins a task that may wait on the main thread (GNO-1494).
pub fn run_blocking(app: &AppHandle) {
    tracing::info!(target: "quit", "shutting down");
    stop_background_tasks(app);

    tauri::async_runtime::block_on(async {
        traffic::stop(app).await;

        if let Err(e) = commands::on_socket(ipc::disconnect).await {
            tracing::warn!(target: "quit", error = %e, "disconnect on quit failed");
        }
        // The probe we hold keeps the worker awake; nobody reads it once we are gone.
        match commands::on_socket(ipc::unprobe).await {
            Ok(resp) => tracing::info!(target: "quit", response = ?resp, "unprobe on quit"),
            Err(ipc::CallError::Service(ipc::ServiceError::InUseByOtherUser)) => {
                tracing::info!(target: "quit", "worker owned by another user, nothing to unprobe")
            }
            Err(e) => tracing::warn!(target: "quit", error = %e, "unprobe on quit failed"),
        }
        if let Err(e) = commands::stop_client().await {
            tracing::warn!(target: "quit", error = %e, "error stopping client on exit");
        }
    });
    update_install::install_on_exit(app);
    tracing::info!(target: "quit", "exit complete");
}

/// Aborts instead of joining: a poll task blocked on a tray update would wait for this thread forever.
fn stop_background_tasks(app: &AppHandle) {
    match app.state::<Mutex<StatusPollingHandle>>().lock() {
        Ok(mut guard) => {
            guard.cancel.cancel();
            if let Some(handle) = guard.handle.take() {
                handle.abort();
            }
        }
        Err(e) => {
            tracing::warn!(target: "quit", error = %e, "status polling lock poisoned at exit")
        }
    }
    match app.state::<Mutex<BalancePollingHandle>>().lock() {
        Ok(mut guard) => {
            guard.cancel.cancel();
            if let Some(handle) = guard.handle.take() {
                handle.abort();
            }
        }
        Err(e) => {
            tracing::warn!(target: "quit", error = %e, "balance polling lock poisoned at exit")
        }
    }
    match app.state::<HeartbeatHandle>().0.lock() {
        Ok(mut guard) => {
            if let Some(handle) = guard.take() {
                handle.abort();
            }
        }
        Err(e) => tracing::warn!(target: "quit", error = %e, "heartbeat lock poisoned at exit"),
    }
}
