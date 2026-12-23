//! Streams the bundled updater's progress to the frontend as
//! `update-install-status` events.
//!
//! The updater runs in two halves: `download` unprivileged, then `install` as
//! root on the file the download left. The state kept here is what the Settings
//! page re-hydrates from after a remount (`get_install_status`), the guard
//! against concurrent runs, and the memory of the downloaded file.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use std::path::PathBuf;
use std::sync::Mutex;

use crate::settings::UpdateChannel;

/// One NDJSON line from `gnosis_vpn-update download` or `install` (serde's
/// default externally-tagged encoding, e.g. `"Downloading"` or
/// `{"Failed":{"stage":"Download","error":"..."}}`).
#[derive(Debug, Deserialize)]
pub enum UpdaterStatus {
    Checking,
    Downloading,
    DownloadProgress { percent: u8 },
    Downloaded { version: String, path: PathBuf },
    Installing,
    Completed { new_version: String },
    Failed { stage: String, error: String },
}

pub fn parse_line(line: &str) -> Option<UpdaterStatus> {
    serde_json::from_str(line).ok()
}

/// Which half of the updater a run drives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Run {
    Download { channel: UpdateChannel },
    Install,
}

impl Run {
    /// What the run shows before the updater names a phase, and for its `Checking`.
    fn first_status(self) -> InstallStatus {
        match self {
            Run::Download { .. } => InstallStatus::Downloading { percent: None },
            Run::Install => InstallStatus::Installing,
        }
    }
}

/// Normalized status for the frontend, e.g. `{"kind":"Downloading","percent":34}`
/// or `{"kind":"Completed","new_version":"0.78.0"}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind")]
pub enum InstallStatus {
    /// `percent` stays absent until the updater reports one; an older updater never does.
    Downloading {
        #[serde(skip_serializing_if = "Option::is_none")]
        percent: Option<u8>,
    },
    Downloaded {
        version: String,
    },
    Installing,
    Completed {
        new_version: String,
    },
    Failed {
        stage: String,
        error: String,
    },
}

impl InstallStatus {
    fn is_terminal(&self) -> bool {
        matches!(
            self,
            InstallStatus::Downloaded { .. }
                | InstallStatus::Completed { .. }
                | InstallStatus::Failed { .. }
        )
    }
}

/// A package `download` left in the user's cache.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadedUpdate {
    pub version: String,
    pub path: PathBuf,
    /// `install` gates the package's version against this channel, as `download` did.
    pub channel: UpdateChannel,
}

/// Event and `get_install_status` payload: the last status and the version waiting to be installed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct InstallSnapshot {
    pub status: Option<InstallStatus>,
    pub downloaded: Option<String>,
}

/// The updater stages at which `install` found the file itself unusable.
fn rejects_download(stage: &str) -> bool {
    matches!(stage, "Check" | "Download" | "Verify")
}

#[derive(Default)]
pub struct InstallState {
    status: Option<InstallStatus>,
    downloaded: Option<DownloadedUpdate>,
    install_on_exit: bool,
}

impl InstallState {
    pub fn snapshot(&self) -> InstallSnapshot {
        InstallSnapshot {
            status: self.status.clone(),
            downloaded: self.downloaded.as_ref().map(|d| d.version.clone()),
        }
    }

    fn is_running(&self) -> bool {
        matches!(&self.status, Some(status) if !status.is_terminal())
    }

    fn begin(&mut self, run: Run) -> Result<(), &'static str> {
        if self.is_running() {
            return Err("InstallInProgress");
        }
        self.status = Some(run.first_status());
        Ok(())
    }

    /// The updater purges its cache for a new release, so the old file cannot be trusted to survive.
    pub fn begin_download(&mut self, channel: UpdateChannel) -> Result<(), &'static str> {
        self.begin(Run::Download { channel })?;
        self.downloaded = None;
        Ok(())
    }

    pub fn begin_install(&mut self) -> Result<DownloadedUpdate, &'static str> {
        let downloaded = self.downloaded.clone().ok_or("NothingDownloaded")?;
        self.begin(Run::Install)?;
        Ok(downloaded)
    }

    /// Applies one updater line; true when it ended the run.
    pub fn record(&mut self, run: Run, line: UpdaterStatus) -> bool {
        let status = match line {
            UpdaterStatus::Checking => run.first_status(),
            UpdaterStatus::Downloading => InstallStatus::Downloading { percent: None },
            UpdaterStatus::DownloadProgress { percent } => InstallStatus::Downloading {
                percent: Some(percent.min(100)),
            },
            UpdaterStatus::Downloaded { version, path } => {
                if let Run::Download { channel } = run {
                    self.downloaded = Some(DownloadedUpdate {
                        version: version.clone(),
                        path,
                        channel,
                    });
                }
                InstallStatus::Downloaded { version }
            }
            UpdaterStatus::Installing => InstallStatus::Installing,
            UpdaterStatus::Completed { new_version } => {
                self.downloaded = None;
                InstallStatus::Completed { new_version }
            }
            UpdaterStatus::Failed { stage, error } => {
                if run == Run::Install && rejects_download(&stage) {
                    self.downloaded = None;
                }
                InstallStatus::Failed { stage, error }
            }
        };
        let ended = status.is_terminal();
        self.status = Some(status);
        ended
    }

    pub fn arm_install_on_exit(&mut self) {
        self.install_on_exit = true;
    }

    /// The package to install on the way out: only after an in-app quit, and never beside a running install.
    pub fn take_exit_install(&mut self) -> Option<DownloadedUpdate> {
        if !self.install_on_exit || self.is_running() {
            return None;
        }
        self.downloaded.take()
    }
}

#[derive(Default)]
pub struct UpdateInstallState(pub Mutex<InstallState>);

#[tauri::command]
pub fn get_install_status(state: State<'_, UpdateInstallState>) -> InstallSnapshot {
    match state.0.lock() {
        Ok(guard) => guard.snapshot(),
        Err(e) => {
            tracing::warn!(target: "update_install", error = %e, "install status lock poisoned");
            InstallSnapshot {
                status: None,
                downloaded: None,
            }
        }
    }
}

/// Called by the quits the user starts in the app; see rule 6 of `docs/window-lifecycle.md`.
pub fn arm_install_on_exit(app: &AppHandle) {
    let state: State<UpdateInstallState> = app.state();
    match state.0.lock() {
        Ok(mut guard) => guard.arm_install_on_exit(),
        Err(e) => {
            tracing::warn!(target: "update_install", error = %e, "install status lock poisoned")
        }
    };
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::{download_update, install_on_exit, install_update};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::{download_update, install_on_exit, install_update};

#[cfg(test)]
mod tests {
    use super::*;

    const DOWNLOAD: Run = Run::Download {
        channel: UpdateChannel::Snapshot,
    };

    fn downloaded_line() -> UpdaterStatus {
        UpdaterStatus::Downloaded {
            version: "1.2.3".to_string(),
            path: PathBuf::from("/cache/gnosisvpn_1.2.3_arm64.pkg"),
        }
    }

    fn failed(stage: &str) -> UpdaterStatus {
        UpdaterStatus::Failed {
            stage: stage.to_string(),
            error: "e".to_string(),
        }
    }

    /// A state holding a finished download.
    fn with_download() -> InstallState {
        let mut state = InstallState::default();
        state.begin_download(UpdateChannel::Snapshot).unwrap();
        assert!(state.record(DOWNLOAD, downloaded_line()));
        state
    }

    #[test]
    fn serializes_kind_tagged_statuses() {
        let v = serde_json::to_value(InstallStatus::Downloading { percent: None }).unwrap();
        assert_eq!(v, serde_json::json!({"kind": "Downloading"}));
        let v = serde_json::to_value(InstallStatus::Downloading { percent: Some(34) }).unwrap();
        assert_eq!(v, serde_json::json!({"kind": "Downloading", "percent": 34}));
        let v = serde_json::to_value(InstallStatus::Downloaded {
            version: "1.2.3".to_string(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"kind": "Downloaded", "version": "1.2.3"})
        );
        let v = serde_json::to_value(InstallStatus::Completed {
            new_version: "1.2.3".to_string(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"kind": "Completed", "new_version": "1.2.3"})
        );
        let v = serde_json::to_value(InstallStatus::Failed {
            stage: "Install".to_string(),
            error: "e".to_string(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"kind": "Failed", "stage": "Install", "error": "e"})
        );
    }

    #[test]
    fn snapshot_names_the_version_but_not_the_path() {
        let v = serde_json::to_value(with_download().snapshot()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "status": {"kind": "Downloaded", "version": "1.2.3"},
                "downloaded": "1.2.3",
            })
        );
        let v = serde_json::to_value(InstallState::default().snapshot()).unwrap();
        assert_eq!(v, serde_json::json!({"status": null, "downloaded": null}));
    }

    #[test]
    fn parses_updater_lines() {
        assert!(matches!(
            parse_line("\"Checking\""),
            Some(UpdaterStatus::Checking)
        ));
        assert!(matches!(
            parse_line(r#"{"DownloadProgress":{"percent":34}}"#),
            Some(UpdaterStatus::DownloadProgress { percent: 34 })
        ));
        match parse_line(
            r#"{"Downloaded":{"version":"1.2.3","path":"/cache/gnosisvpn_1.2.3_arm64.pkg"}}"#,
        ) {
            Some(UpdaterStatus::Downloaded { version, path }) => {
                assert_eq!(version, "1.2.3");
                assert_eq!(path, PathBuf::from("/cache/gnosisvpn_1.2.3_arm64.pkg"));
            }
            other => panic!("unexpected: {other:?}"),
        }
        match parse_line(r#"{"Failed":{"stage":"Download","error":"boom"}}"#) {
            Some(UpdaterStatus::Failed { stage, error }) => {
                assert_eq!(stage, "Download");
                assert_eq!(error, "boom");
            }
            other => panic!("unexpected: {other:?}"),
        }
        assert!(parse_line("").is_none());
        assert!(parse_line("not json").is_none());
        assert!(parse_line(r#"{"Unknown":{}}"#).is_none());
    }

    #[test]
    fn checking_shows_the_phase_of_its_own_run() {
        let mut state = InstallState::default();
        state.begin_download(UpdateChannel::Snapshot).unwrap();
        assert!(!state.record(DOWNLOAD, UpdaterStatus::Checking));
        assert_eq!(
            state.snapshot().status,
            Some(InstallStatus::Downloading { percent: None })
        );
        assert!(!state.record(DOWNLOAD, UpdaterStatus::DownloadProgress { percent: 250 }));
        assert_eq!(
            state.snapshot().status,
            Some(InstallStatus::Downloading { percent: Some(100) })
        );

        let mut state = with_download();
        state.begin_install().unwrap();
        assert!(!state.record(Run::Install, UpdaterStatus::Checking));
        assert_eq!(state.snapshot().status, Some(InstallStatus::Installing));
    }

    #[test]
    fn a_download_is_remembered_with_its_channel() {
        let mut state = with_download();
        assert_eq!(state.snapshot().downloaded.as_deref(), Some("1.2.3"));
        let downloaded = state.begin_install().unwrap();
        assert_eq!(
            downloaded.path,
            PathBuf::from("/cache/gnosisvpn_1.2.3_arm64.pkg")
        );
        assert_eq!(downloaded.channel, UpdateChannel::Snapshot);
    }

    #[test]
    fn only_one_run_at_a_time() {
        let mut state = InstallState::default();
        assert_eq!(state.begin_install(), Err("NothingDownloaded"));
        state.begin_download(UpdateChannel::Stable).unwrap();
        assert_eq!(
            state.begin_download(UpdateChannel::Stable),
            Err("InstallInProgress")
        );

        let mut state = with_download();
        state.begin_install().unwrap();
        assert_eq!(state.begin_install(), Err("InstallInProgress"));
        assert_eq!(
            state.begin_download(UpdateChannel::Stable),
            Err("InstallInProgress")
        );
        // the refused download must not have dropped the file the install is using
        assert_eq!(state.snapshot().downloaded.as_deref(), Some("1.2.3"));
    }

    #[test]
    fn a_new_download_forgets_the_old_file() {
        let mut state = with_download();
        state.begin_download(UpdateChannel::Snapshot).unwrap();
        assert_eq!(state.snapshot().downloaded, None);
        assert!(state.record(DOWNLOAD, failed("Download")));
        assert_eq!(state.begin_install(), Err("NothingDownloaded"));
    }

    #[test]
    fn a_failed_install_keeps_the_file_unless_the_file_was_refused() {
        for (stage, kept) in [
            ("Install", true),
            ("Authorization", true),
            ("Spawn", true),
            ("Process", true),
            ("Check", false),
            ("Download", false),
            ("Verify", false),
        ] {
            let mut state = with_download();
            state.begin_install().unwrap();
            assert!(state.record(Run::Install, failed(stage)));
            assert_eq!(state.snapshot().downloaded.is_some(), kept, "{stage}");
        }
    }

    #[test]
    fn a_completed_install_leaves_nothing_to_install() {
        let mut state = with_download();
        state.begin_install().unwrap();
        assert!(!state.record(Run::Install, UpdaterStatus::Installing));
        assert!(state.record(
            Run::Install,
            UpdaterStatus::Completed {
                new_version: "1.2.3".to_string()
            }
        ));
        assert_eq!(state.snapshot().downloaded, None);
    }

    #[test]
    fn exit_installs_only_when_armed_and_idle() {
        let mut state = with_download();
        assert_eq!(state.take_exit_install(), None);

        state.arm_install_on_exit();
        assert_eq!(
            state.take_exit_install().map(|d| d.version).as_deref(),
            Some("1.2.3")
        );
        // taken once: a second Exit pass starts no second installer
        assert_eq!(state.take_exit_install(), None);

        let mut state = InstallState::default();
        state.arm_install_on_exit();
        assert_eq!(state.take_exit_install(), None);

        let mut state = with_download();
        state.arm_install_on_exit();
        state.begin_install().unwrap();
        assert_eq!(state.take_exit_install(), None);
    }
}
