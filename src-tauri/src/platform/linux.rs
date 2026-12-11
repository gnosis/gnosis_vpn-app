use super::PlatformInterface;

pub struct LinuxPlatform;

impl PlatformInterface for LinuxPlatform {
    fn setup_system_tray() -> Result<(), String> {
        // System tray setup will be handled in the main Tauri application
        // This is just a placeholder for any Linux-specific setup
        Ok(())
    }
}

/// Whether a StatusNotifierItem host shows tray items; Fedora GNOME ships none.
pub fn tray_host_present() -> bool {
    let registered = zbus::blocking::Connection::session().and_then(|bus| {
        let watcher = zbus::blocking::Proxy::new(
            &bus,
            "org.kde.StatusNotifierWatcher",
            "/StatusNotifierWatcher",
            "org.kde.StatusNotifierWatcher",
        )?;
        watcher.get_property::<bool>("IsStatusNotifierHostRegistered")
    });
    match registered {
        Ok(registered) => registered,
        Err(e) => {
            tracing::info!(target: "window", error = %e, "no StatusNotifierItem host");
            false
        }
    }
}

/// The single-instance plugin forwards only argv, so a launch hands its activation token over this file.
fn activation_token_path() -> Option<std::path::PathBuf> {
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")?;
    Some(std::path::Path::new(&runtime_dir).join("gnosisvpn-app-activation-token"))
}

/// Called from `main` before GTK consumes the launcher's token.
pub fn stash_activation_token() {
    // The window is X11 (GDK_BACKEND=x11), so the startup ID is the token that applies.
    let token =
        std::env::var("DESKTOP_STARTUP_ID").or_else(|_| std::env::var("XDG_ACTIVATION_TOKEN"));
    let (Ok(token), Some(path)) = (token, activation_token_path()) else {
        return;
    };
    if let Err(e) = std::fs::write(&path, token) {
        eprintln!("cannot stash activation token at {}: {e}", path.display());
    }
}

/// The first instance owns its own token through GTK; a stale file would misfocus a later launch.
pub fn clear_activation_token() {
    if let Some(path) = activation_token_path() {
        let _ = std::fs::remove_file(path);
    }
}

/// Lets the window manager focus the window past focus-stealing prevention (GNO-1589).
pub fn apply_activation_token(app: &tauri::AppHandle) {
    use gtk::prelude::GtkWindowExt;
    use tauri::Manager;

    let Some(path) = activation_token_path() else {
        return;
    };
    let token = std::fs::read_to_string(&path);
    let _ = std::fs::remove_file(&path);
    let Ok(token) = token else {
        tracing::info!(target: "window", "second instance brought no activation token");
        return;
    };
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // The single-instance callback runs on a zbus thread; GTK is main-thread only.
    let target = window.clone();
    let queued = window.run_on_main_thread(move || match target.gtk_window() {
        Ok(gtk_window) => {
            tracing::info!(target: "window", "applying activation token");
            gtk_window.set_startup_id(&token);
        }
        Err(e) => tracing::warn!(target: "window", error = %e, "cannot reach the GTK window"),
    });
    if let Err(e) = queued {
        tracing::warn!(target: "window", error = %e, "cannot queue the activation token");
    }
}

/// OS release name from os-release(5), e.g. "Ubuntu 24.04.3 LTS".
pub fn os_distribution() -> Option<String> {
    ["/etc/os-release", "/usr/lib/os-release"]
        .iter()
        .find_map(|path| std::fs::read_to_string(path).ok())
        .and_then(|contents| os_release_pretty_name(&contents))
}

/// `PRETTY_NAME` from an os-release(5) file, falling back to `NAME VERSION_ID`.
fn os_release_pretty_name(contents: &str) -> Option<String> {
    let field = |key: &str| {
        contents.lines().find_map(|line| {
            let value = unquote(line.strip_prefix(key)?.strip_prefix('=')?.trim())?;
            (!value.is_empty()).then_some(value)
        })
    };
    field("PRETTY_NAME").or_else(|| {
        let name = field("NAME")?;
        Some(match field("VERSION_ID") {
            Some(version) => format!("{name} {version}"),
            None => name,
        })
    })
}

/// Decodes a shell-style os-release(5) value; `None` when its quoting is malformed.
fn unquote(raw: &str) -> Option<String> {
    let mut out = String::new();
    if let Some(rest) = raw.strip_prefix('\'') {
        let (inner, tail) = rest.split_once('\'')?;
        return tail.is_empty().then(|| inner.to_string());
    }
    if let Some(rest) = raw.strip_prefix('"') {
        let mut chars = rest.chars();
        loop {
            match chars.next()? {
                '"' => return chars.as_str().is_empty().then_some(out),
                '\\' => match chars.next()? {
                    c @ ('"' | '\\' | '`' | '$') => out.push(c),
                    c => out.extend(['\\', c]),
                },
                c => out.push(c),
            }
        }
    }
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        out.push(if c == '\\' { chars.next()? } else { c });
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn os_release_pretty_name_prefers_pretty_name() {
        let contents =
            "NAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nPRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\n";
        assert_eq!(
            os_release_pretty_name(contents).as_deref(),
            Some("Ubuntu 24.04.3 LTS")
        );
    }

    #[test]
    fn os_release_pretty_name_falls_back_to_name_and_version() {
        assert_eq!(
            os_release_pretty_name("NAME=NixOS\nVERSION_ID='25.11'\n").as_deref(),
            Some("NixOS 25.11")
        );
        assert_eq!(
            os_release_pretty_name("NAME=Arch Linux\n").as_deref(),
            Some("Arch Linux")
        );
        assert_eq!(os_release_pretty_name("ID=foo\n"), None);
    }

    #[test]
    fn os_release_pretty_name_decodes_shell_escapes() {
        assert_eq!(
            os_release_pretty_name(r#"PRETTY_NAME="Foo \"Bar\"""#).as_deref(),
            Some(r#"Foo "Bar""#)
        );
        assert_eq!(
            os_release_pretty_name(r#"PRETTY_NAME="a \$b \\ \`c\` \d""#).as_deref(),
            Some(r"a $b \ `c` \d")
        );
        assert_eq!(
            os_release_pretty_name(r"PRETTY_NAME='C:\dir'").as_deref(),
            Some(r"C:\dir")
        );
        assert_eq!(
            os_release_pretty_name(r"PRETTY_NAME=Foo\ Bar").as_deref(),
            Some("Foo Bar")
        );
    }

    #[test]
    fn malformed_pretty_name_falls_back_to_name_and_version() {
        for pretty in [r#""Ubuntu"#, r#""Ubuntu\""#, r#""Ubuntu"x"#, "'Ubuntu"] {
            let contents = format!("PRETTY_NAME={pretty}\nNAME=Ubuntu\nVERSION_ID=24.04\n");
            assert_eq!(
                os_release_pretty_name(&contents).as_deref(),
                Some("Ubuntu 24.04"),
                "{pretty}"
            );
        }
    }
}
