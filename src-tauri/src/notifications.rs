use tauri::{AppHandle, State};
use tauri_plugin_notification::NotificationExt;

use std::collections::HashSet;
use std::sync::Mutex;

/// Everything the app tells the user through the OS, each kind at most once per run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Notice {
    UpdateAvailable,
}

impl Notice {
    fn title(self) -> &'static str {
        match self {
            Notice::UpdateAvailable => "Update available",
        }
    }

    fn body(self) -> &'static str {
        match self {
            Notice::UpdateAvailable => "Gnosis VPN update is available",
        }
    }
}

/// The kinds already sent; kept here because a webview reload forgets.
#[derive(Default)]
pub struct Notifications {
    sent: Mutex<HashSet<Notice>>,
}

impl Notifications {
    /// True for the first notice of its kind in this run.
    fn claim(&self, notice: Notice) -> bool {
        self.sent
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(notice)
    }

    fn send(&self, app: &AppHandle, notice: Notice) {
        if !self.claim(notice) {
            return;
        }
        // The plugin delivers in the background and drops the outcome, so this logs the request only.
        let shown = app
            .notification()
            .builder()
            .title(notice.title())
            .body(notice.body())
            .show();
        match shown {
            Ok(()) => tracing::info!(target: "notification", ?notice, "requested"),
            Err(e) => {
                tracing::warn!(target: "notification", ?notice, error = %e, "cannot request")
            }
        }
    }
}

#[tauri::command]
pub fn notify_update_available(app: AppHandle, notifications: State<'_, Notifications>) {
    notifications.send(&app, Notice::UpdateAvailable);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_kind_is_sent_once_per_run() {
        let notifications = Notifications::default();
        assert!(notifications.claim(Notice::UpdateAvailable));
        assert!(!notifications.claim(Notice::UpdateAvailable));
    }
}
