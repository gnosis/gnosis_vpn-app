//! Runs the bundled `gnosis_vpn-update` binary and streams its progress via
//! `INSTALL_STATUS_EVENT`.
//!
//! The updater prints NDJSON on stdout — one externally-tagged value per
//! line: `"Checking"` → `"Downloading"` → `"Installing"` → a terminal
//! `{"Completed":{...}}` or `{"Failed":{...}}`, with `{"DownloadProgress":{...}}`
//! lines while downloading (contract documented in the gnosis_vpn-toolkit
//! repo). stderr carries human logs only.

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use super::{InstallStatus, UpdateInstallState};
use crate::admin;
use crate::toolkit;

use std::path::Path;

const INSTALL_STATUS_EVENT: &str = "update-install-status";

/// One NDJSON line from `gnosis_vpn-update update` (serde's default
/// externally-tagged encoding, e.g. `"Downloading"` or
/// `{"Failed":{"stage":"Download","error":"..."}}`).
#[derive(Debug, Deserialize)]
enum UpdaterStatus {
    Checking,
    Downloading,
    DownloadProgress { percent: u8 },
    Installing,
    Completed { new_version: String },
    Failed { stage: String, error: String },
}

impl From<UpdaterStatus> for InstallStatus {
    fn from(s: UpdaterStatus) -> Self {
        match s {
            UpdaterStatus::Checking => InstallStatus::Checking,
            UpdaterStatus::Downloading => InstallStatus::Downloading { percent: None },
            UpdaterStatus::DownloadProgress { percent } => InstallStatus::Downloading {
                percent: Some(percent.min(100)),
            },
            UpdaterStatus::Installing => InstallStatus::Installing,
            UpdaterStatus::Completed { new_version } => InstallStatus::Completed { new_version },
            UpdaterStatus::Failed { stage, error } => InstallStatus::Failed { stage, error },
        }
    }
}

impl InstallStatus {
    // Only the install flow (this file) needs to know when a status is terminal.
    fn is_terminal(&self) -> bool {
        matches!(
            self,
            InstallStatus::Completed { .. } | InstallStatus::Failed { .. }
        )
    }
}

fn parse_line(line: &str) -> Option<InstallStatus> {
    serde_json::from_str::<UpdaterStatus>(line)
        .ok()
        .map(InstallStatus::from)
}

/// Store the status (re-hydration + in-progress guard) and broadcast it.
fn publish(app: &AppHandle, status: InstallStatus) {
    match &status {
        InstallStatus::Failed { stage, error } => {
            tracing::error!(target: "update_install", %stage, %error, "install failed")
        }
        // A tick, not a state change: up to a hundred of them per download.
        InstallStatus::Downloading { percent: Some(_) } => {}
        other => tracing::info!(target: "update_install", status = ?other, "install status"),
    }
    let state: State<UpdateInstallState> = app.state();
    match state.0.lock() {
        Ok(mut guard) => *guard = Some(status.clone()),
        Err(e) => {
            tracing::warn!(target: "update_install", error = %e, "install status lock poisoned")
        }
    }
    let _ = app.emit(INSTALL_STATUS_EVENT, &status);
}

/// Start the updater and return immediately; progress arrives as
/// `update-install-status` events. `Err` means the run never started.
#[tauri::command]
pub fn install_update(app: AppHandle, channel: String, force: bool) -> Result<(), String> {
    use std::collections::VecDeque;
    use std::io::BufRead;
    use std::process::Stdio;

    const STDERR_TAIL_LINES: usize = 10;

    // Parsed through the enum rather than compared against a hand-written list
    // of spellings, which silently rejected `experimental` when it was added.
    let Some(parsed) = crate::settings::UpdateChannel::from_wire(&channel) else {
        tracing::warn!(target: "update_install", %channel, "rejected invalid update channel");
        return Err("InvalidChannel".to_string());
    };
    // Forward the enum's own spelling, never the caller's string.
    let channel = toolkit::channel_arg(parsed);

    // The same lookup the version and update checks use.
    let Some(updater) = toolkit::locate() else {
        tracing::warn!(target: "update_install", "updater binary not installed");
        return Err("ToolkitMissing".to_string());
    };
    let updater = updater.to_string_lossy().into_owned();

    // Claim the in-progress guard before spawning; every exit path of the
    // reader thread below ends in a terminal status, which re-arms it.
    {
        let state: State<UpdateInstallState> = app.state();
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        if matches!(&*guard, Some(s) if !s.is_terminal()) {
            tracing::warn!(target: "update_install", "install already in progress, rejecting");
            return Err("InstallInProgress".to_string());
        }
        *guard = Some(InstallStatus::Checking);
    }
    let _ = app.emit(INSTALL_STATUS_EVENT, &InstallStatus::Checking);

    tracing::info!(target: "update_install", %updater, %channel, force, "starting updater");
    // The password dialog returns output only once the updater exits, so root streams it into a FIFO instead.
    let fifo = std::env::temp_dir().join(format!("gnosisvpn-update-{}.fifo", std::process::id()));
    if let Err(e) = make_fifo(&fifo) {
        publish(
            &app,
            InstallStatus::Failed {
                stage: "Spawn".to_string(),
                error: e.clone(),
            },
        );
        return Err(format!("Spawn: {e}"));
    }
    // `--output json`: the updater defaults to plain text; the reader parses one status object per line.
    let mut shell = format!(
        "{} update --output json --channel {channel}",
        admin::shell_quote(&updater)
    );
    if force {
        shell.push_str(" --force");
    }
    shell.push_str(&format!(
        " > {}",
        admin::shell_quote(&fifo.to_string_lossy())
    ));
    let mut child = match admin::admin_command(&shell, "Gnosis VPN wants to install an update.")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_file(&fifo);
            publish(
                &app,
                InstallStatus::Failed {
                    stage: "Spawn".to_string(),
                    error: e.to_string(),
                },
            );
            return Err(format!("Spawn: {e}"));
        }
    };

    // stderr is human logs; drain it (a full pipe would stall the updater)
    // keeping a short tail for the fallback error below.
    let stderr = child.stderr.take();
    let stderr_tail = std::thread::spawn(move || {
        let mut tail: VecDeque<String> = VecDeque::with_capacity(STDERR_TAIL_LINES);
        if let Some(stderr) = stderr {
            for line in std::io::BufReader::new(stderr)
                .lines()
                .map_while(Result::ok)
            {
                if tail.len() == STDERR_TAIL_LINES {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
        }
        tail.into_iter().collect::<Vec<_>>().join("\n")
    });

    let reader = std::thread::spawn({
        let app = app.clone();
        let fifo = fifo.clone();
        move || {
            let mut saw_terminal = false;
            // Blocks until root opens the FIFO for writing, or release_fifo_reader below gives up on it.
            let file = match std::fs::File::open(&fifo) {
                Ok(file) => file,
                Err(e) => {
                    tracing::warn!(target: "update_install", error = %e, "cannot open updater FIFO");
                    return saw_terminal;
                }
            };
            for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
                match parse_line(&line) {
                    Some(status) => {
                        saw_terminal |= status.is_terminal();
                        publish(&app, status);
                    }
                    None => {
                        tracing::warn!(target: "update_install", line, "unrecognized updater output")
                    }
                }
            }
            saw_terminal
        }
    });

    std::thread::spawn(move || {
        let exit = child.wait();
        release_fifo_reader(&fifo);
        let saw_terminal = reader.join().unwrap_or_else(|_| {
            tracing::warn!(target: "update_install", "stdout reader thread panicked");
            false
        });
        let _ = std::fs::remove_file(&fifo);
        let tail = stderr_tail.join().unwrap_or_else(|_| {
            tracing::warn!(target: "update_install", "stderr reader thread panicked");
            String::new()
        });
        if saw_terminal {
            return;
        }
        if admin::is_cancelled(&tail) {
            publish(
                &app,
                InstallStatus::Failed {
                    stage: "Authorization".to_string(),
                    error: admin::CANCELLED.to_string(),
                },
            );
            return;
        }
        // Process killed or output never parsed: the frontend and the guard still need a terminal status.
        let exit_desc = match exit {
            Ok(status) => status.to_string(),
            Err(e) => format!("wait failed: {e}"),
        };
        publish(
            &app,
            InstallStatus::Failed {
                stage: "Process".to_string(),
                error: format!("updater exited without a result ({exit_desc}); {tail}"),
            },
        );
    });

    Ok(())
}

fn make_fifo(path: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(path);
    let output = std::process::Command::new("/usr/bin/mkfifo")
        .args(["-m", "600"])
        .arg(path)
        .output()
        .map_err(|e| format!("cannot run mkfifo: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "mkfifo failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

/// A blocked reader gets EOF from a writer that opens and closes; with no reader left, open fails with ENXIO.
fn release_fifo_reader(fifo: &Path) {
    use std::os::unix::fs::OpenOptionsExt;
    let _ = std::fs::OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(fifo);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_phase_lines() {
        assert!(matches!(
            parse_line("\"Checking\""),
            Some(InstallStatus::Checking)
        ));
        assert!(matches!(
            parse_line("\"Downloading\""),
            Some(InstallStatus::Downloading { percent: None })
        ));
        assert!(matches!(
            parse_line(
                r#"{"DownloadProgress":{"percent":34,"bytes_done":340,"total_bytes":1000}}"#
            ),
            Some(InstallStatus::Downloading { percent: Some(34) })
        ));
        assert!(matches!(
            parse_line("\"Installing\""),
            Some(InstallStatus::Installing)
        ));
    }

    #[test]
    fn parses_terminal_lines() {
        match parse_line(r#"{"Completed":{"new_version":"0.78.0"}}"#) {
            Some(InstallStatus::Completed { new_version }) => assert_eq!(new_version, "0.78.0"),
            other => panic!("unexpected: {other:?}"),
        }
        match parse_line(r#"{"Failed":{"stage":"Download","error":"boom"}}"#) {
            Some(InstallStatus::Failed { stage, error }) => {
                assert_eq!(stage, "Download");
                assert_eq!(error, "boom");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn rejects_malformed_lines() {
        assert!(parse_line("").is_none());
        assert!(parse_line("not json").is_none());
        assert!(parse_line(r#"{"Unknown":{}}"#).is_none());
    }

    #[test]
    fn non_terminal_vs_terminal() {
        assert!(!InstallStatus::Checking.is_terminal());
        assert!(!InstallStatus::Downloading { percent: None }.is_terminal());
        assert!(!InstallStatus::Installing.is_terminal());
        assert!(
            InstallStatus::Completed {
                new_version: String::new()
            }
            .is_terminal()
        );
        assert!(
            InstallStatus::Failed {
                stage: String::new(),
                error: String::new()
            }
            .is_terminal()
        );
    }
}
