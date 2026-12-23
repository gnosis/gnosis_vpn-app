# Logging

How the app writes its log file and what the exported log bundle must look like.
The bundle goes to support through the log uploader, which validates it
strictly.

## Stack

- Rust logs through `tracing` with a daily-rotating `tracing-appender` file plus
  stdout (`src-tauri/src/logging.rs`). Seven files are kept, the default filter
  is `info`, `RUST_LOG` overrides it.
- Why `tracing`, not `tauri-plugin-log`: `gnosis_vpn-lib` emits structured
  `tracing` events (socket, config, client, balance) that land in the app's file
  for free. A `log`-based plugin would drop them. It also matches the daemon.
- An unwritable log dir falls back to stdout with one notice; logging never
  stops the app.
- Panics are routed into the log file, since no launcher keeps stderr.

## What to log

- **User interactions log at `info`**: connect/disconnect, tray items, window
  show/hide, destination picks, update phases, log export.
- **State changes, never poll ticks.** Retry and poll loops repeat the same
  failure every few seconds; route them through `warn_on_change` in
  `src-tauri/src/commands.rs`, which logs only when the message changes.
- **One owner per failure.** The backend logs a failing command, so the frontend
  does not log the same error again.
- **Settings: keys, never values.** `settings.rs` logs `?keys` on update.
- **Never raise log levels.** Field disks are capped; use state-change lines or
  bounded summaries instead of more volume.
- Use structured fields (`target`, `error = %e`) over formatted strings.

## Frontend logs

Everything goes through `src/utils/appLog.ts`:

- `logInfo` / `logWarn` / `logError` mirror to devtools and persist via the
  `log_from_frontend` command, which stamps the webview label as `origin`.
- Status lines come from the main window only; both windows poll, so the second
  would duplicate them. `logMessage` also drops a line equal to the previous
  one.
- Status-line ownership is split:
  - `logStateChange` (`src/stores/appStore.ts`) owns session transitions:
    connect, phase-bearing reconnect, disconnect.
  - `buildLogContent` (`appLog.ts`) owns everything else, including a reconnect
    waiting on route health (phase-less or parked on a target), which it logs as
    `Reconnecting: X - waiting for route`, mirroring `ConnectionStatus.tsx`.
  - A line belongs to exactly one of them; `buildLogContent` returns nothing
    while a session transition is in flight.

## Export bundle

`export_logs` (`src-tauri/src/commands.rs`) concatenates system info, the app
logs, the daemon logs (rotated `.gz` files decompressed), the worker logs and
the updater logs into one file. The uploader accepts only this shape:

- **One zstd frame of plain UTF-8 text.** No tar, zip or other archive: the
  uploader rejects archive signatures and NUL-heavy payloads, so `tar.zst` fails
  too. Sections are separated by `===== title (file) =====` headers instead.
- **Filename `gnosis_vpn-YYYYMMDD-HHMMSS.log.zst`**, regex-checked. The default
  comes from `logBundleFileName` (`src/utils/logBundle.ts`); `export_logs`
  re-adds `.zst` if the user strips it.
- **ASCII preamble first.** The uploader UTF-8-checks only the first 100 bytes;
  a multi-byte character cut there gets the bundle rejected.
- **At most 100 MB compressed**, enforced server-side.
- Source files are named without their absolute path; bundles get shared.

Changing the export format means changing the uploader in the same step.

## Updater logs

- A driven install (`gnosis_vpn-update install`, macOS) runs as root and writes
  its own log to `/Library/Logs/GnosisVPN/updates.log`; the bundle reads that
  file. The app cannot capture it: the pkg kills the app mid-install.
- `check-update` and `version` run unprivileged and cannot write there, so a
  failed run leaves its stderr tail in the app log (`target: "toolkit"`).
- `download` cannot write there either; its failure is in the app log as the
  updater reported it (`target: "update_install"`).
- Download progress events are not logged; only phase changes are.
