#[cfg(target_os = "macos")]
#[macro_use]
extern crate objc;

use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager};
use tokio::sync::Notify;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

#[cfg(target_os = "macos")]
mod admin;
mod cli;
mod commands;
mod country_names;
mod exit_label;
mod icons;
mod last_balance;
mod logging;
mod navigation;
mod platform;
mod quit;
pub mod render;
mod service_control;
pub mod settings;
mod theme;
pub mod toolkit;
pub mod traffic;
pub mod tray;
pub mod types;
pub mod update_install;

use cli::{Cli, get_log_uploader_website_url};
use commands::{
    check_update, connect, disconnect, export_logs, get_cached_state, has_tray_host, hide_window,
    log_from_frontend, probe, quick_probe, quit_app, run_initialization_loop, set_app_icon,
    set_mode, set_status_poll_fast, unprobe,
};
use gnosis_vpn_ipc::{self as ipc, InfoResponse};
use icons::{IconState, TrayIconState, determine_tray_icon, start_icon_heartbeat};
use platform::{Platform, PlatformInterface, get_platform, get_system_info};
use service_control::{get_service_not_running_info, start_service};
use settings::{SettingsStore, ThemePreference, get_settings, update_settings};
use theme::apply_preference as apply_theme_preference;
#[cfg(target_os = "linux")]
use theme::spawn_linux_theme_monitor;
use toolkit::get_toolkit_version;
use tray::{
    PendingSettings, create_tray_menu, handle_tray_event, show_main_window, show_settings,
    take_settings_target, toggle_main_window_visibility,
};
use types::ConnectionState;
use types::{BalanceResponse, NamedStatus};
use update_install::{UpdateInstallState, download_update, get_install_status, install_update};

pub(crate) struct HeartbeatHandle(pub(crate) Mutex<Option<tauri::async_runtime::JoinHandle<()>>>);

pub enum PollingExit {
    Cancelled,
    NeedsReinit,
}

pub struct StatusPollingHandle {
    pub cancel: CancellationToken,
    pub handle: Option<tauri::async_runtime::JoinHandle<PollingExit>>,
    pub trigger: Arc<Notify>,
    /// Caps the poll interval while the destination list is open and quick-probe results are awaited.
    pub fast: Arc<AtomicBool>,
}

pub struct BalancePollingHandle {
    pub cancel: CancellationToken,
    pub handle: Option<tauri::async_runtime::JoinHandle<()>>,
    /// Pulls the next poll in when the main window gains focus.
    pub trigger: Arc<Notify>,
}

pub struct AppStateCache {
    pub status: watch::Sender<Option<Result<Option<NamedStatus>, String>>>,
    pub balance: watch::Sender<Option<Result<Option<BalanceResponse>, String>>>,
    pub service_info: watch::Sender<Option<InfoResponse>>,
}

#[cfg(target_os = "macos")]
fn install_macos_about_panel_override(
    app: &tauri::AppHandle,
    package_version: String,
    icon_path: Option<String>,
) {
    use objc::declare::ClassDecl;
    use objc::runtime::{Class, Object, Sel};
    use std::sync::OnceLock;

    type Id = *mut Object;

    static PACKAGE_VERSION: OnceLock<String> = OnceLock::new();
    static ICON_PATH: OnceLock<Option<String>> = OnceLock::new();
    let _ = PACKAGE_VERSION.set(package_version);
    let _ = ICON_PATH.set(icon_path);

    // NSMenuItem stores its target as unsafe_unretained, so the handler must
    // outlive the menu item (i.e. live for the process). Park it in a static
    // OnceLock so it's a deliberate singleton instead of an orphaned pointer.
    struct HandlerPtr(Id);
    unsafe impl Send for HandlerPtr {}
    unsafe impl Sync for HandlerPtr {}

    static HANDLER_CLASS: OnceLock<&'static Class> = OnceLock::new();
    static HANDLER: OnceLock<HandlerPtr> = OnceLock::new();
    let cls: &'static Class = HANDLER_CLASS.get_or_init(|| {
        let superclass = class!(NSObject);
        let mut decl = ClassDecl::new("GnosisVpnAboutHandler", superclass)
            .expect("failed to declare GnosisVpnAboutHandler");
        extern "C" fn show_about(_this: &Object, _cmd: Sel, _sender: Id) {
            unsafe {
                // alloc/init returns +1; autorelease lets the AppKit run loop pool drain it.
                let ns_string = |s: &str| -> Id {
                    let alloc: Id = msg_send![class!(NSString), alloc];
                    let utf8_encoding: usize = 4;
                    let string: Id = msg_send![
                        alloc,
                        initWithBytes: s.as_ptr() as *const std::os::raw::c_void
                        length: s.len()
                        encoding: utf8_encoding
                    ];
                    msg_send![string, autorelease]
                };
                let version_str = PACKAGE_VERSION.get().map(String::as_str).unwrap_or("");
                let ns_version = ns_string(version_str);
                // "ApplicationVersion" maps to NSAboutPanelOptionApplicationVersion —
                // the main "Version X" line on the standard About panel (overrides
                // CFBundleShortVersionString). The "Version" key, by contrast,
                // controls the parenthesized build number.
                let ns_app_version_key = ns_string("ApplicationVersion");

                // Build a mutable dictionary so we can also add the icon when available.
                let options: Id = msg_send![class!(NSMutableDictionary), dictionary];
                let _: () = msg_send![options, setObject: ns_version forKey: ns_app_version_key];

                if let Some(Some(path)) = ICON_PATH.get() {
                    let ns_path = ns_string(path);
                    let image: Id = msg_send![class!(NSImage), alloc];
                    let image: Id = msg_send![image, initWithContentsOfFile: ns_path];
                    if !image.is_null() {
                        let image: Id = msg_send![image, autorelease];
                        let ns_icon_key = ns_string("ApplicationIcon");
                        let _: () = msg_send![options, setObject: image forKey: ns_icon_key];
                    }
                }

                let app: Id = msg_send![class!(NSApplication), sharedApplication];
                let _: () = msg_send![app, orderFrontStandardAboutPanelWithOptions: options];
            }
        }
        unsafe {
            decl.add_method(
                sel!(showAbout:),
                show_about as extern "C" fn(&Object, Sel, Id),
            );
        }
        decl.register()
    });

    let _ = app.run_on_main_thread(move || unsafe {
        let app_ns: Id = msg_send![class!(NSApplication), sharedApplication];
        let main_menu: Id = msg_send![app_ns, mainMenu];
        if main_menu.is_null() {
            return;
        }
        let count: i64 = msg_send![main_menu, numberOfItems];
        if count < 1 {
            return;
        }
        let app_menu_item: Id = msg_send![main_menu, itemAtIndex: 0i64];
        if app_menu_item.is_null() {
            return;
        }
        let app_submenu: Id = msg_send![app_menu_item, submenu];
        if app_submenu.is_null() {
            return;
        }
        let sub_count: i64 = msg_send![app_submenu, numberOfItems];
        if sub_count < 1 {
            return;
        }
        let about_item: Id = msg_send![app_submenu, itemAtIndex: 0i64];
        if about_item.is_null() {
            return;
        }

        let handler: Id = HANDLER.get_or_init(|| HandlerPtr(msg_send![cls, new])).0;
        let _: () = msg_send![about_item, setTarget: handler];
        let _: () = msg_send![about_item, setAction: sel!(showAbout:)];
    });
}

/// The default app menu with its Quit swapped for one whose label can follow the connection state.
#[cfg(target_os = "macos")]
fn build_macos_app_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};

    let menu = Menu::default(app)?;
    let quit_item = MenuItem::with_id(
        app,
        tray::APP_MENU_QUIT_ID,
        tray::quit_label(false),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    app.manage(tray::AppMenuQuitItem(Mutex::new(quit_item.clone())));

    let Some(MenuItemKind::Submenu(app_submenu)) = menu.items()?.into_iter().next() else {
        tracing::warn!(target: "window", "default menu has no app submenu, keeping its Quit");
        return Ok(menu);
    };
    // Tauri's default app submenu ends with the predefined Quit.
    if let Some(default_quit) = app_submenu.items()?.last() {
        app_submenu.remove(default_quit)?;
    }
    app_submenu.append(&quit_item)?;
    Ok(menu)
}

fn hide_to_tray(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let _ = window.hide();
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Window close and the tray toggle both end here, so neither leaves the traffic pane capturing unseen.
pub(crate) fn hide_main_window(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    // Reopening shows the plain main screen; the capture ends with the pane.
    if !traffic::pane::collapse_now(app) {
        hide_to_tray(app, window);
        return;
    }
    let window = window.clone();
    let handle = app.clone();
    let shows_before = tray::SHOW_COUNT.load(std::sync::atomic::Ordering::Acquire);
    tauri::async_runtime::spawn(async move {
        // A shrink applied after hiding skips the window manager's gravity.
        tokio::time::sleep(traffic::pane::COLLAPSE_SETTLE).await;
        let shown_again =
            tray::SHOW_COUNT.load(std::sync::atomic::Ordering::Acquire) != shows_before;
        if shown_again {
            tracing::info!(target: "window", "shown again during pane collapse, staying visible");
        } else {
            hide_to_tray(&handle, &window);
        }
        let _ = window.emit_to("main", "traffic:closed", ());
        traffic::stop(&handle).await;
    });
}

/// Fire and forget: the service steps probing back down once routes are ready.
fn send_probing_boost() {
    tauri::async_runtime::spawn(async {
        if let Err(e) = commands::on_socket(ipc::probing_boost).await {
            tracing::debug!(target: "window", error = %e, "probing boost call failed");
        }
    });
}

fn nudge_status_poll(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<Mutex<StatusPollingHandle>>() else {
        return;
    };
    match state.lock() {
        Ok(guard) => guard.trigger.notify_one(),
        Err(e) => {
            tracing::warn!(target: "status", error = %e, "cannot trigger status poll on focus")
        }
    };
}

fn nudge_balance_poll(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<Mutex<BalancePollingHandle>>() else {
        return;
    };
    match state.lock() {
        Ok(guard) => guard.trigger.notify_one(),
        Err(e) => {
            tracing::warn!(target: "balance", error = %e, "cannot trigger balance poll on focus")
        }
    };
}

#[cfg(target_os = "linux")]
pub use platform::linux::stash_activation_token;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cli = Cli::from_env();
    cli::init_socket_path(cli.socket_path.clone());

    tauri::Builder::default()
        .manage(cli)
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tracing::info!(target: "window", "second instance launched, focusing existing window");
            #[cfg(target_os = "linux")]
            platform::linux::apply_activation_token(app);
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(navigation::init())
        .plugin(tauri_plugin_dialog::init())
        .on_menu_event(|app, event| {
            if event.id.as_ref() == tray::APP_MENU_QUIT_ID {
                tracing::info!(target: "window", "app menu quit requested");
                quit::request(app);
            }
        })
        .setup(|app| {
            // Logging first so everything below is captured; failure must not block startup.
            match logging::log_dir(app) {
                Ok(dir) => match logging::init(&dir) {
                    Ok(filter) => {
                        let pkg = app.package_info();
                        let cli = app.state::<Cli>();
                        tracing::info!(
                            name = %pkg.name,
                            version = %pkg.version,
                            os = std::env::consts::OS,
                            arch = std::env::consts::ARCH,
                            args = ?std::env::args().collect::<Vec<_>>(),
                            log_uploader_website_url = %cli.log_uploader_website_url,
                            log_filter = %filter,
                            log_dir = %dir.display(),
                            "starting",
                        );
                    }
                    Err(e) => eprintln!("failed to initialize file logging: {e}"),
                },
                Err(e) => eprintln!("failed to resolve app log dir: {e}"),
            }
            let render_profile = render::init();
            tracing::info!(
                target: "render",
                software_rendering = render_profile.software_rendering,
                cpu_cores = render_profile.cpu_cores,
                reason = %render_profile.reason,
                compositing_disabled = std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_some(),
                "webview rendering",
            );

            // Load settings (settings.json) before any UI decisions
            let settings_path = app
                .path()
                .app_config_dir()
                .inspect_err(|e| tracing::error!(error = %e, "cannot resolve app config dir"))?
                .join("settings.json");
            let settings_store = SettingsStore::load(settings_path.clone());
            tracing::info!(target: "settings", path = %settings_path.display(), settings = ?settings_store.current(), "loaded");
            app.manage(settings_store);

            let theme_preference = app.state::<SettingsStore>().current().theme;
            if theme_preference != ThemePreference::Auto {
                apply_theme_preference(app.handle(), theme_preference);
            }

            app.manage(PendingSettings::default());

            // Create tray menu
            let menu = create_tray_menu(app.handle())
                .inspect_err(|e| tracing::error!(error = %e, "cannot create tray menu"))?;

            let resource_dir = app
                .path()
                .resource_dir()
                .inspect_err(|e| tracing::error!(error = %e, "cannot resolve resource dir"))?;
            let icon_cache = icons::IconCache::load(&resource_dir)
                .inspect_err(|e| tracing::error!(error = %e, "cannot load icon cache"))?;

            let icon_name: &str = determine_tray_icon(
                &ConnectionState::Disconnected,
                icons::FundsLevel::Sufficient,
            );

            let icon = icon_cache.tray_image(icon_name).ok_or_else(|| {
                tracing::error!(icon_name, "missing tray icon");
                format!("Missing tray icon: {icon_name}")
            })?;

            app.manage(icon_cache);

            // Create tray icon
            let builder = TrayIconBuilder::with_id("menu_extra")
                .menu(&menu)
                .icon(icon)
                .icon_as_template(true);
            let tray = builder
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        tracing::info!(target: "tray", "quit requested");
                        quit::request(app);
                    }
                    "show" => {
                        tracing::info!(target: "tray", "toggle main window");
                        toggle_main_window_visibility(app);
                    }
                    "settings" => {
                        tracing::info!(target: "tray", "settings requested");
                        show_settings(app, "general");
                    }
                    "usage" => {
                        tracing::info!(target: "tray", "usage requested");
                        show_settings(app, "usage");
                    }
                    "traffic" => {
                        tracing::info!(target: "traffic", "traffic pane requested");
                        traffic::show(app);
                    }
                    "check_update" => {
                        tracing::info!(target: "tray", "update check requested");
                        show_settings(app, "check-update");
                    }
                    other => tracing::warn!(target: "tray", id = other, "unknown tray menu item"),
                })
                .on_tray_icon_event(|tray, event| {
                    handle_tray_event(tray.app_handle(), event);
                })
                .show_menu_on_left_click(false)
                .build(app)
                .inspect_err(|e| tracing::error!(error = %e, "cannot create tray icon"))?;

            app.manage(TrayIconState {
                tray: Mutex::new(tray),
                current_icon: Mutex::new(icon_name.to_string()),
            });

            let icon_state = Arc::new(Mutex::new(IconState {
                is_animating: false,
                current_icon: icons::APP_ICON_DISCONNECTED.to_string(),
                funds_level: None,
            }));
            app.manage(icon_state.clone());

            let heartbeat_handle = start_icon_heartbeat(app.handle().clone(), icon_state);
            app.manage(HeartbeatHandle(Mutex::new(Some(heartbeat_handle))));

            #[cfg(target_os = "linux")]
            spawn_linux_theme_monitor(app.handle().clone());

            // Setup platform-specific functionality
            if let Err(e) = Platform::setup_system_tray() {
                tracing::warn!(error = %e, "platform tray setup unavailable");
            }

            // Prevent macOS App Nap from throttling the process when backgrounded.
            // The token must stay alive for the process lifetime; Tauri's managed
            // state keeps it until the application exits.
            #[cfg(target_os = "macos")]
            app.manage(platform::macos::disable_app_nap());

            // macOS About menu: replace the default "About" (which shows the app
            // bundle version) with one that shows the gnosis-vpn package version.
            #[cfg(target_os = "macos")]
            {
                // Before the About override, which patches this menu's first item.
                let app_menu = build_macos_app_menu(app.handle())
                    .inspect_err(|e| tracing::error!(error = %e, "cannot build app menu"))?;
                app.set_menu(app_menu)?;
                let app_handle = app.handle().clone();
                let icon_path: Option<String> = app
                    .path()
                    .resource_dir()
                    .ok()
                    .map(|d| {
                        d.join("icons")
                            .join("app-icons")
                            .join(icons::APP_ICON_DISCONNECTED)
                    })
                    .and_then(|p| p.to_str().map(String::from));
                tauri::async_runtime::spawn(async move {
                    let fallback = "Version: Something is wrong".to_string();
                    // The toolkit reads the installed version straight from the version file
                    let from_toolkit = match toolkit::version().await {
                        Ok(info) => info.package_version,
                        Err(e) => {
                            tracing::info!(target: "about_panel", error = %e, "toolkit unavailable, asking daemon");
                            None
                        }
                    };
                    let pkg: String = match from_toolkit {
                        Some(pkg) => pkg,
                        None => {
                            match commands::on_socket(ipc::info).await {
                                Ok(info) => {
                                    // debug: the init loop's "initialized" line already records versions
                                    tracing::debug!(
                                        target: "about_panel",
                                        package_version = ?info.package_version,
                                        "daemon info"
                                    );
                                    info.package_version.unwrap_or_else(|| fallback.clone())
                                }
                                Err(e) => {
                                    tracing::warn!(target: "about_panel", error = %e, "daemon call failed");
                                    fallback.clone()
                                }
                            }
                        }
                    };
                    install_macos_about_panel_override(&app_handle, pkg, icon_path);
                });
            }

            // Intercept window close to hide to tray instead of exiting
            if let Some(window) = app.get_webview_window("main") {
                let app_handle = app.handle().clone();
                let window_clone = window.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        tracing::info!(target: "window", "main window close requested, hiding to tray");
                        api.prevent_close();
                        hide_main_window(&app_handle, &window_clone);
                    }
                    tauri::WindowEvent::Focused(true) => {
                        send_probing_boost();
                        nudge_status_poll(&app_handle);
                        nudge_balance_poll(&app_handle);
                    }
                    _ => {}
                });
            }

            // Decide initial window visibility based on settings
            if let Some(window) = app.get_webview_window("main") {
                let start_minimized_setting = app.state::<SettingsStore>().current().start_minimized;
                let tray_host = platform::tray_host_present();
                // Without a tray host a hidden start leaves nothing on screen.
                let start_minimized = start_minimized_setting && tray_host;
                tracing::info!(target: "window", start_minimized_setting, tray_host, start_minimized, "initial window visibility");
                #[cfg(target_os = "macos")]
                {
                    let policy = if start_minimized {
                        tauri::ActivationPolicy::Accessory
                    } else {
                        tauri::ActivationPolicy::Regular
                    };
                    app.set_activation_policy(policy);
                }

                if !start_minimized {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }

            // Logout and `kill` end the session scope with SIGTERM, which tao does not handle.
            #[cfg(target_os = "linux")]
            {
                platform::linux::clear_activation_token();
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use tokio::signal::unix::{SignalKind, signal};
                    let mut sigterm = match signal(SignalKind::terminate()) {
                        Ok(sigterm) => sigterm,
                        Err(e) => {
                            tracing::error!(target: "quit", error = %e, "cannot listen for SIGTERM");
                            return;
                        }
                    };
                    sigterm.recv().await;
                    tracing::info!(target: "quit", "SIGTERM received");
                    app_handle.exit(0);
                });
            }

            // status polling handle (cancellation token + join handle + trigger)
            app.manage(Mutex::new(StatusPollingHandle {
                cancel: CancellationToken::new(),
                handle: None,
                trigger: Arc::new(Notify::new()),
                fast: Arc::new(AtomicBool::new(false)),
            }));

            // balance polling handle — started alongside status polling
            app.manage(Mutex::new(BalancePollingHandle {
                cancel: CancellationToken::new(),
                handle: None,
                trigger: Arc::new(Notify::new()),
            }));

            // last update-install status: re-hydration + concurrent-install guard
            app.manage(UpdateInstallState::default());

            app.manage(traffic::TrafficState::default());
            app.manage(traffic::pane::PaneState::default());

            let (status_tx, _) = watch::channel(None);
            let last_balance = last_balance::LastBalanceStore::load(
                app.path().app_config_dir()?.join(last_balance::FILE_NAME),
            );
            // A fresh worker withholds its balance for the first seconds; start from the last one seen.
            let (balance_tx, _) = watch::channel(last_balance.current().map(|b| Ok(Some(b))));
            app.manage(last_balance);
            let (service_info_tx, _) = watch::channel(None);
            app.manage(AppStateCache {
                status: status_tx,
                balance: balance_tx,
                service_info: service_info_tx,
            });

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                run_initialization_loop(app_handle).await;
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            connect,
            set_mode,
            disconnect,
            probe,
            quick_probe,
            unprobe,
            set_status_poll_fast,
            export_logs,
            log_from_frontend,
            set_app_icon,
            get_log_uploader_website_url,
            check_update,
            get_cached_state,
            has_tray_host,
            hide_window,
            quit_app,
            get_settings,
            update_settings,
            get_platform,
            get_system_info,
            download_update,
            install_update,
            get_install_status,
            take_settings_target,
            get_toolkit_version,
            get_service_not_running_info,
            start_service,
            render::get_render_profile,
            traffic::traffic_interfaces,
            traffic::traffic_start,
            traffic::traffic_frame,
            traffic::traffic_stop,
            traffic::pane::traffic_pane
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            tauri::RunEvent::Exit => quit::run_blocking(app_handle),
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                tracing::info!(target: "window", "reopen requested");
                show_main_window(app_handle);
            }
            _ => {}
        });
}
