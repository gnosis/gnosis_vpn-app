//! Runs the bundled `gnosis_vpn-update` binary and streams its progress via
//! `INSTALL_STATUS_EVENT`.
//!
//! `download` runs as the user and ends in `{"Downloaded":{...}}`; `install`
//! runs as root on that file and ends in `{"Completed":{...}}`. Both print
//! NDJSON on stdout, one externally-tagged value per line, and either can end
//! in `{"Failed":{...}}` (contract documented in the gnosis_vpn-toolkit repo).
//! stderr carries human logs only.

use tauri::{AppHandle, Emitter, Manager, State};

use super::{DownloadedUpdate, InstallState, Run, UpdateInstallState, UpdaterStatus, parse_line};
use crate::admin;
use crate::settings::UpdateChannel;
use crate::toolkit;

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, ChildStderr, Command, ExitStatus, Stdio};
use std::thread::JoinHandle;

const INSTALL_STATUS_EVENT: &str = "update-install-status";
const STDERR_TAIL_LINES: usize = 10;
/// Tells the pkg not to reopen the app; the user was quitting.
const NO_LAUNCH_FLAG: &str = "--no-launch";

/// Store the line (re-hydration, run guard, downloaded file) and broadcast the result; true when it ended the run.
fn publish(app: &AppHandle, run: Run, line: UpdaterStatus) -> bool {
    match &line {
        UpdaterStatus::Failed { stage, error } => {
            tracing::error!(target: "update_install", ?run, %stage, %error, "updater failed")
        }
        // A tick, not a state change: up to a hundred of them per download.
        UpdaterStatus::DownloadProgress { .. } => {}
        // The path names the user's home, and logs get shared.
        UpdaterStatus::Downloaded { version, .. } => {
            tracing::info!(target: "update_install", %version, "update downloaded")
        }
        other => tracing::info!(target: "update_install", status = ?other, "updater status"),
    }
    let state: State<UpdateInstallState> = app.state();
    let (ended, snapshot) = match state.0.lock() {
        Ok(mut guard) => (guard.record(run, line), guard.snapshot()),
        Err(e) => {
            tracing::warn!(target: "update_install", error = %e, "install status lock poisoned");
            return false;
        }
    };
    let _ = app.emit(INSTALL_STATUS_EVENT, &snapshot);
    ended
}

/// Claim the run guard and broadcast the run's first status; every exit path of a run ends in a terminal status, which re-arms it.
fn begin<T>(
    app: &AppHandle,
    claim: impl FnOnce(&mut InstallState) -> Result<T, &'static str>,
) -> Result<T, String> {
    let state: State<UpdateInstallState> = app.state();
    let (claimed, snapshot) = {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        let claimed = claim(&mut guard).map_err(|e| {
            tracing::warn!(target: "update_install", reason = e, "updater run rejected");
            e.to_string()
        })?;
        (claimed, guard.snapshot())
    };
    let _ = app.emit(INSTALL_STATUS_EVENT, &snapshot);
    Ok(claimed)
}

fn fail_spawn(app: &AppHandle, run: Run, error: String) -> String {
    let rejection = format!("Spawn: {error}");
    publish(
        app,
        run,
        UpdaterStatus::Failed {
            stage: "Spawn".to_string(),
            error,
        },
    );
    rejection
}

/// stderr is human logs; drain it (a full pipe would stall the updater) keeping a short tail for `conclude`.
fn drain_stderr(stderr: Option<ChildStderr>) -> JoinHandle<String> {
    std::thread::spawn(move || {
        let mut tail: VecDeque<String> = VecDeque::with_capacity(STDERR_TAIL_LINES);
        if let Some(stderr) = stderr {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if tail.len() == STDERR_TAIL_LINES {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
        }
        tail.into_iter().collect::<Vec<_>>().join("\n")
    })
}

/// Publishes every status line of `source`; true when one of them ended the run.
fn read_statuses(app: &AppHandle, run: Run, source: impl Read) -> bool {
    let mut saw_terminal = false;
    for line in BufReader::new(source).lines().map_while(Result::ok) {
        match parse_line(&line) {
            Some(status) => saw_terminal |= publish(app, run, status),
            None => {
                tracing::warn!(target: "update_install", line, "unrecognized updater output")
            }
        }
    }
    saw_terminal
}

/// Process killed or output never parsed: the frontend and the guard still need a terminal status.
fn conclude(
    app: &AppHandle,
    run: Run,
    reader: JoinHandle<bool>,
    exit: std::io::Result<ExitStatus>,
    stderr_tail: JoinHandle<String>,
) {
    let saw_terminal = reader.join().unwrap_or_else(|_| {
        tracing::warn!(target: "update_install", "stdout reader thread panicked");
        false
    });
    let tail = stderr_tail.join().unwrap_or_else(|_| {
        tracing::warn!(target: "update_install", "stderr reader thread panicked");
        String::new()
    });
    if saw_terminal {
        return;
    }
    let failure = if admin::is_cancelled(&tail) {
        UpdaterStatus::Failed {
            stage: "Authorization".to_string(),
            error: admin::CANCELLED.to_string(),
        }
    } else {
        let exit_desc = match exit {
            Ok(status) => status.to_string(),
            Err(e) => format!("wait failed: {e}"),
        };
        UpdaterStatus::Failed {
            stage: "Process".to_string(),
            error: format!("updater exited without a result ({exit_desc}); {tail}"),
        }
    };
    publish(app, run, failure);
}

/// Start the download and return immediately; progress arrives as
/// `update-install-status` events. `Err` means the run never started.
#[tauri::command]
pub fn download_update(app: AppHandle, channel: String) -> Result<(), String> {
    // Parsed through the enum rather than compared against a hand-written list
    // of spellings, which silently rejected `experimental` when it was added.
    let Some(channel) = UpdateChannel::from_wire(&channel) else {
        tracing::warn!(target: "update_install", %channel, "rejected invalid update channel");
        return Err("InvalidChannel".to_string());
    };
    // The same lookup the version and update checks use.
    let Some(updater) = toolkit::locate() else {
        tracing::warn!(target: "update_install", "updater binary not installed");
        return Err("ToolkitMissing".to_string());
    };
    let run = Run::Download { channel };
    begin(&app, |state| state.begin_download(channel))?;

    tracing::info!(target: "update_install", updater = %updater.display(), ?channel, "starting download");
    // `--output json`: the updater defaults to plain text; the reader parses one status object per line.
    let spawned = Command::new(&updater)
        .args(["download", "--output", "json", "--channel"])
        .arg(toolkit::channel_arg(channel))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(e) => return Err(fail_spawn(&app, run, e.to_string())),
    };

    let stderr_tail = drain_stderr(child.stderr.take());
    let stdout = child.stdout.take();
    let reader = std::thread::spawn({
        let app = app.clone();
        move || stdout.is_some_and(|stdout| read_statuses(&app, run, stdout))
    });
    std::thread::spawn(move || {
        let exit = child.wait();
        conclude(&app, run, reader, exit, stderr_tail);
    });

    Ok(())
}

/// The root half: `install` on the file the last download left, without the network.
fn install_shell(updater: &Path, downloaded: &DownloadedUpdate, relaunch: bool) -> String {
    let mut shell = format!(
        "{} install --output json --file {} --channel {}",
        admin::shell_quote(&updater.to_string_lossy()),
        admin::shell_quote(&downloaded.path.to_string_lossy()),
        toolkit::channel_arg(downloaded.channel),
    );
    if !relaunch {
        shell.push(' ');
        shell.push_str(NO_LAUNCH_FLAG);
    }
    shell
}

fn spawn_admin(shell: &str, prompt: &str, stderr: Stdio) -> std::io::Result<Child> {
    admin::admin_command(shell, prompt)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr)
        .spawn()
}

/// Install the downloaded update and return immediately; progress arrives as
/// `update-install-status` events. `Err` means the run never started.
#[tauri::command]
pub fn install_update(app: AppHandle) -> Result<(), String> {
    let Some(updater) = toolkit::locate() else {
        tracing::warn!(target: "update_install", "updater binary not installed");
        return Err("ToolkitMissing".to_string());
    };
    let run = Run::Install;
    let downloaded = begin(&app, InstallState::begin_install)?;

    tracing::info!(target: "update_install", updater = %updater.display(), version = %downloaded.version, "starting install");
    // The password dialog returns output only once the updater exits, so root streams it into a FIFO instead.
    let fifo = std::env::temp_dir().join(format!("gnosisvpn-update-{}.fifo", std::process::id()));
    if let Err(e) = make_fifo(&fifo) {
        return Err(fail_spawn(&app, run, e));
    }
    let shell = format!(
        "{} > {}",
        install_shell(&updater, &downloaded, true),
        admin::shell_quote(&fifo.to_string_lossy())
    );
    let mut child = match spawn_admin(
        &shell,
        "Gnosis VPN wants to install an update.",
        Stdio::piped(),
    ) {
        Ok(child) => child,
        Err(e) => {
            let _ = std::fs::remove_file(&fifo);
            return Err(fail_spawn(&app, run, e.to_string()));
        }
    };

    let stderr_tail = drain_stderr(child.stderr.take());
    let reader = std::thread::spawn({
        let app = app.clone();
        let fifo = fifo.clone();
        // Blocks until root opens the FIFO for writing, or release_fifo_reader below gives up on it.
        move || match std::fs::File::open(&fifo) {
            Ok(file) => read_statuses(&app, run, file),
            Err(e) => {
                tracing::warn!(target: "update_install", error = %e, "cannot open updater FIFO");
                false
            }
        }
    });
    std::thread::spawn(move || {
        let exit = child.wait();
        release_fifo_reader(&fifo);
        conclude(&app, run, reader, exit, stderr_tail);
        let _ = std::fs::remove_file(&fifo);
    });

    Ok(())
}

/// Rule 6 of `docs/window-lifecycle.md`: the dialog and the install outlive this process, so nothing is waited on.
pub fn install_on_exit(app: &AppHandle) {
    let state: State<UpdateInstallState> = app.state();
    let downloaded = match state.0.lock() {
        Ok(mut guard) => guard.take_exit_install(),
        Err(e) => {
            tracing::warn!(target: "update_install", error = %e, "install status lock poisoned");
            None
        }
    };
    let Some(downloaded) = downloaded else {
        return;
    };
    let Some(updater) = toolkit::locate() else {
        tracing::warn!(target: "update_install", "updater binary not installed");
        return;
    };
    let shell = format!(
        "{} > /dev/null 2>&1",
        install_shell(&updater, &downloaded, false)
    );
    match spawn_admin(
        &shell,
        "Gnosis VPN wants to install the downloaded update.",
        Stdio::null(),
    ) {
        Ok(_) => {
            tracing::info!(target: "update_install", version = %downloaded.version, "installing the downloaded update on quit")
        }
        Err(e) => {
            tracing::warn!(target: "update_install", error = %e, "cannot start the install on quit")
        }
    }
}

fn make_fifo(path: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(path);
    let output = Command::new("/usr/bin/mkfifo")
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

    use std::path::PathBuf;

    fn downloaded() -> DownloadedUpdate {
        DownloadedUpdate {
            version: "1.2.3".to_string(),
            path: PathBuf::from("/Users/o'neil/Library/Caches/GnosisVPN/updates/gnosisvpn.pkg"),
            channel: UpdateChannel::Snapshot,
        }
    }

    #[test]
    fn install_shell_quotes_the_file_and_names_its_channel() {
        let updater = Path::new("/usr/local/bin/gnosis_vpn-update");
        assert_eq!(
            install_shell(updater, &downloaded(), true),
            "'/usr/local/bin/gnosis_vpn-update' install --output json --file \
             '/Users/o'\\''neil/Library/Caches/GnosisVPN/updates/gnosisvpn.pkg' --channel snapshot"
        );
    }

    #[test]
    fn a_quit_install_tells_the_pkg_not_to_reopen_the_app() {
        let updater = Path::new("/usr/local/bin/gnosis_vpn-update");
        assert!(install_shell(updater, &downloaded(), false).ends_with(" --no-launch"));
        assert!(!install_shell(updater, &downloaded(), true).contains("--no-launch"));
    }
}
