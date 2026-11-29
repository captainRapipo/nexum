//! Nexum Tauri core: window/tray lifecycle, sidecar management and command registry.

mod agent;
mod alerts;
mod cleaner;
#[cfg(feature = "devtest")]
mod devtest;
mod drive_history;
mod drivers;
mod elevation;
mod external;
mod failsafe;
mod frames;
mod procs;
mod purge_log;
mod report;
mod safe_fs;
mod self_usage;
mod sensor_log;
mod settings;
mod spec;
mod state;
mod system_info;
mod tuning;
mod updater;
mod util;

use std::sync::atomic::Ordering;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent, Wry};

use state::AppState;
use util::lock;

pub(crate) const MAIN_WINDOW: &str = "main";
pub(crate) const TRAY_ID: &str = "nexum-tray";
/// Tray menu id of the sensor-log toggle (CONTRACT §2 tray menu).
const TRAY_SENSOR_LOG: &str = "sensor-log";
const LOG_START_LABEL: &str = "Start sensor log";
const LOG_STOP_LABEL: &str = "Stop sensor log";

/// Tray entries that open a view: (menu id = `navigate` payload = ViewId, label).
const TRAY_VIEWS: [(&str, &str); 7] = [
    ("dashboard", "Dashboard"),
    ("sensors", "Sensors"),
    ("system", "System"),
    ("storage", "Storage"),
    ("cooling", "Cooling"),
    ("drivers", "Drivers"),
    ("gaming", "Gaming"),
];

/// The tray's sensor-log menu item (its label follows `SensorLogStatus.active`).
struct TrayLogItem(MenuItem<Wry>);

/// Sets the tray's sensor-log label (`Start sensor log` / `Stop sensor log`).
pub(crate) fn set_tray_log_label(app: &AppHandle, active: bool) {
    if let Some(item) = app.try_state::<TrayLogItem>() {
        let item = item.0.clone();
        let label = if active { LOG_STOP_LABEL } else { LOG_START_LABEL };
        // `set_text` waits for the main thread; callers may sit on the agent reader path.
        std::thread::spawn(move || {
            if let Err(e) = item.set_text(label) {
                eprintln!("[nexum] tray label: {e}");
            }
        });
    }
}

/// Tray "Start/Stop sensor log": starts with `Settings.sensorLogIntervalMs` and every visible
/// sensor (`ids:null`), or stops the running log.
fn toggle_sensor_log(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        if app.state::<AppState>().sensor_log.is_active() {
            sensor_log::stop(&app);
        } else if let Err(e) = sensor_log::start(&app, None, None) {
            eprintln!("[nexum] sensor log: {e}");
        }
    });
}

/// `navigate` payload for a tray menu id (CONTRACT §2 tray menu), or `None` for ids that do
/// not navigate.
fn tray_navigation(id: &str) -> Option<&'static str> {
    if id == "clean-caches" {
        return Some("quick-clean");
    }
    TRAY_VIEWS.iter().find(|(v, _)| *v == id).map(|(v, _)| *v)
}

/// Shows, restores and focuses the main window; restores the normal poll interval, the
/// sensor stream and the self-usage readout if the window was hidden in the tray.
pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        // The local test build can show its window without taking the focus (tools/dev).
        #[cfg(feature = "devtest")]
        let shown = devtest::show(&window);
        #[cfg(not(feature = "devtest"))]
        let shown = false;
        if !shown {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    let state = app.state::<AppState>();
    if state.in_tray.swap(false, Ordering::SeqCst) {
        agent::apply_interval(app);
        agent::sync_sensor_stream(app, false);
    }
}

/// Hides the main window to the tray: telemetry throttled (>= 5 s), sensor stream off,
/// self-usage paused (CONTRACT §2, minimized to tray).
pub(crate) fn hide_to_tray(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let state = app.state::<AppState>();
    if !state.in_tray.swap(true, Ordering::SeqCst) {
        agent::apply_interval(app);
        agent::sync_sensor_stream(app, false);
    }
}

/// True when the tray icon exists (hiding the window is only safe with a way back).
fn has_tray(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY_ID).is_some()
}

pub(crate) fn navigate(app: &AppHandle, target: &str) {
    show_main_window(app);
    let _ = app.emit("navigate", target.to_string());
}

/// Quits Nexum (tray "Quit", and the updater once the installer runs).
pub(crate) fn quit(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.quitting.store(true, Ordering::SeqCst);
    // The sidecar is shut down gracefully in RunEvent::Exit.
    app.exit(0);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Nexum", true, None::<&str>)?;
    let mut views = Vec::with_capacity(TRAY_VIEWS.len());
    for (id, label) in TRAY_VIEWS {
        views.push(MenuItem::with_id(app, id, label, true, None::<&str>)?);
    }
    let log_label = if app.state::<AppState>().sensor_log.is_active() {
        LOG_STOP_LABEL
    } else {
        LOG_START_LABEL
    };
    let log_item = MenuItem::with_id(app, TRAY_SENSOR_LOG, log_label, true, None::<&str>)?;
    let clean = MenuItem::with_id(app, "clean-caches", "Clean caches…", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = Vec::new();
    items.push(&show);
    items.push(&sep1);
    for v in &views {
        items.push(v);
    }
    items.push(&sep2);
    items.push(&log_item);
    items.push(&clean);
    items.push(&sep3);
    items.push(&quit_item);
    let menu = Menu::with_items(app, &items)?;
    app.manage(TrayLogItem(log_item.clone()));

    #[cfg(not(feature = "devtest"))]
    let tooltip = "Nexum".to_string();
    // The local test build names itself in the tray and has a grey icon (tools/dev).
    #[cfg(feature = "devtest")]
    let tooltip = devtest::tray_tooltip("Nexum");
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            match id {
                "show" => show_main_window(app),
                "quit" => {
                    #[cfg(feature = "devtest")]
                    devtest::note("quit asked by the tray menu");
                    quit(app)
                }
                TRAY_SENSOR_LOG => toggle_sensor_log(app),
                other => {
                    if let Some(target) = tray_navigation(other) {
                        navigate(app, target);
                    }
                }
            }
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => show_main_window(tray.app_handle()),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        #[cfg(not(feature = "devtest"))]
        let icon = icon.clone();
        #[cfg(feature = "devtest")]
        let icon = devtest::grey_icon(icon);
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

pub fn run() {
    // Before anything else (no threads, no WebView yet): drop inherited variables a standard
    // user could have set to load code into this elevated process or its children.
    util::scrub_inherited_environment();

    let context = tauri::generate_context!();
    // The local test build stops here unless it is isolated and not elevated (tools/dev).
    #[cfg(feature = "devtest")]
    devtest::guard(&context.config().identifier);

    // Started by `restart_as_admin`: let the previous (non-elevated) instance exit first, or
    // the single-instance plugin would hand this launch back to it.
    elevation::wait_for_previous_instance();

    let launched_minimized = std::env::args()
        .skip(1)
        .any(|a| a.eq_ignore_ascii_case("--minimized"));

    let app = tauri::Builder::default()
        // Must be the first plugin: a second launch focuses the running instance.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let minimized = args
                .iter()
                .skip(1)
                .any(|a| a.eq_ignore_ascii_case("--minimized"));
            #[cfg(feature = "devtest")]
            devtest::note(if minimized { "second launch with --minimized: nothing to do" } else { "second launch: show the window" });
            if !minimized {
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_shell::init())
        // Rust-side only (CONTRACT §0): no capability grants the WebView notification access.
        .plugin(tauri_plugin_notification::init())
        // In-app updates (CONTRACT §2.15). Used only from `updater.rs`; no capability grants
        // the WebView the plugin's own commands, and this is the only line outside that file
        // that names the plugin.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            system_info::get_system_info,
            drivers::get_drivers,
            system_info::get_volumes,
            system_info::get_physical_disks,
            cleaner::scan_trash,
            cleaner::purge_trash,
            drivers::export_drivers,
            drivers::backup_drivers,
            agent::set_poll_interval,
            agent::set_fan_preset,
            agent::set_fan_control,
            settings::get_settings,
            settings::save_settings,
            agent::get_agent_status,
            agent::restart_agent,
            external::open_external,
            agent::get_sensor_tree,
            agent::set_sensor_stream,
            agent::reset_sensor_stats,
            spec::get_system_spec,
            failsafe::get_fan_failsafe_state,
            failsafe::dismiss_fan_failsafe,
            elevation::restart_as_admin,
            external::open_reliability_monitor,
            cleaner::scan_trash_details,
            frames::get_frame_state,
            frames::set_frame_capture,
            frames::set_frame_target,
            frames::set_frame_window,
            frames::set_frame_excludes,
            frames::list_presenting_processes,
            sensor_log::start_sensor_log,
            sensor_log::stop_sensor_log,
            sensor_log::get_sensor_log_status,
            alerts::get_health_alerts,
            alerts::dismiss_alert,
            alerts::set_tray_sensors,
            drive_history::get_drive_history,
            report::save_report,
            tuning::get_tuning_state,
            tuning::run_tuning_probe,
            updater::get_update_state,
            updater::check_for_update,
            updater::install_update,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let loaded = settings::init(&handle);
            #[cfg(feature = "devtest")]
            devtest::watch_quit_file(&handle);
            // Before the window is shown for the first time (tools/dev: no focus is ever taken).
            #[cfg(feature = "devtest")]
            devtest::keep_focus_away(&handle);
            #[cfg(feature = "devtest")]
            devtest::mark(&handle);

            if let Err(e) = build_tray(&handle) {
                eprintln!("[nexum] tray icon unavailable: {e}");
            }

            // The window is created hidden (tauri.conf.json `visible: false`) so a minimized
            // start never flashes it. Without a tray icon there would be no way back to a
            // hidden window, so it is always shown in that case.
            if (launched_minimized || loaded.start_minimized) && has_tray(&handle) {
                hide_to_tray(&handle);
            } else {
                show_main_window(&handle);
            }

            // MF-13: a fan write-ahead flag left by an earlier run means fans may be stuck at a
            // manual speed. Warn before the agent starts; its `hello` settles the state.
            let flag = failsafe::flag_exists();
            failsafe::update(&handle, |t, now| t.on_app_start(flag, now));

            // Notification click → show Nexum on the Dashboard (CONTRACT §2.10.4).
            alerts::register_notification_click(&handle);

            agent::start(&handle);
            agent::start_watchdog(&handle);
            alerts::start(&handle);
            self_usage::start(&handle);
            settings::refresh_autostart_in_background(&handle);
            // Makes no request unless the user chose automatic checks (CONTRACT §2.15.3).
            updater::start(&handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != MAIN_WINDOW {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                let to_tray = lock(&state.settings).minimize_to_tray && has_tray(app);
                let hide = to_tray && !state.quitting.load(Ordering::SeqCst);
                #[cfg(feature = "devtest")]
                devtest::note(if hide { "close request: hidden to the tray" } else { "close request: the window closes and Nexum quits" });
                if hide {
                    api.prevent_close();
                    hide_to_tray(app);
                }
            }
        })
        .build(context)
        .expect("error while building Nexum");

    app.run(|app, event| {
        #[cfg(feature = "devtest")]
        devtest::note_run_event(&event);
        if let RunEvent::Exit = event {
            // A sensor log never survives a restart of Nexum (flush + close first).
            sensor_log::shutdown(app);
            agent::shutdown(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_ids_map_to_navigate_targets() {
        for (id, _) in TRAY_VIEWS {
            assert_eq!(tray_navigation(id), Some(id));
        }
        assert_eq!(tray_navigation("clean-caches"), Some("quick-clean"));
        assert_eq!(tray_navigation("show"), None);
        assert_eq!(tray_navigation("quit"), None);
        assert_eq!(tray_navigation("fans"), None, "the old view id is gone");
        let ids: Vec<&str> = TRAY_VIEWS.iter().map(|(v, _)| *v).collect();
        assert_eq!(
            ids,
            vec!["dashboard", "sensors", "system", "storage", "cooling", "drivers", "gaming"]
        );
        assert_eq!(tray_navigation(TRAY_SENSOR_LOG), None, "the log toggle does not navigate");
    }

    /// The window has no native title bar (CONTRACT §4.6.1 "Window chrome"): the toolbar's drag
    /// area and the caption buttons the app draws are the only way to move, minimise, maximise
    /// or close it with the pointer, and each of them needs its permission. The window's
    /// settings and the capability must change together.
    #[test]
    fn window_chrome_settings_and_permissions_agree() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let windows = conf["app"]["windows"].as_array().expect("app.windows");
        assert_eq!(windows.len(), 1);
        let window = &windows[0];
        assert_eq!(window["label"], MAIN_WINDOW);
        assert_eq!(window["decorations"], false, "the toolbar is the title bar");
        assert_eq!(window["shadow"], true, "border, rounded corners and resize frame come with the shadow");
        assert_eq!(window["resizable"], true);
        assert_eq!((window["width"].as_u64(), window["height"].as_u64()), (Some(1600), Some(960)));
        assert_eq!((window["minWidth"].as_u64(), window["minHeight"].as_u64()), (Some(1280), Some(800)));

        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).expect("capabilities/default.json");
        let applies_to: Vec<&str> = capability["windows"].as_array().expect("windows").iter().filter_map(|w| w.as_str()).collect();
        assert!(applies_to.contains(&MAIN_WINDOW));
        let granted: Vec<&str> = capability["permissions"].as_array().expect("permissions").iter().filter_map(|p| p.as_str()).collect();
        for needed in [
            // is-maximized, is-focused, the window events and the double press on the toolbar.
            "core:default",
            "core:window:allow-start-dragging",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-close",
        ] {
            assert!(granted.contains(&needed), "the window chrome needs the permission {needed}");
        }
    }
}
