//! The local test rig (tools/dev/README.md). This module exists only in a build with the
//! cargo feature `devtest`: a debug build that runs next to an installed, running Nexum
//! without touching it.
//!
//! What the feature changes, all of it in this file or behind `cfg!(feature = "devtest")`:
//! * the manifest asks for `asInvoker` instead of `requireAdministrator` (build.rs), so the
//!   build starts without a UAC prompt and runs in limited mode;
//! * [`guard`] refuses to start with any identifier but [`IDENTIFIER`] (the single-instance
//!   key, the settings folder and the WebView2 profile all derive from it) and refuses to
//!   run elevated;
//! * `util::DATA_DIR` and the logon task name are `NexumDevTest`;
//! * `restart_as_admin` is refused, so nothing in the UI can raise a UAC prompt;
//! * `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` survives the environment scrub (DevTools port);
//! * [`show`] can show the window without taking the keyboard focus;
//! * diagnostics (stderr) can go to the file named by `NEXUM_DEVTEST_LOG`;
//! * [`watch_quit_file`] lets tools/dev stop the build through the normal quit path.
//!
//! The sensor service is the normal one. Without administrator rights it never writes to
//! hardware and never deletes the fan flag; it reads `%ProgramData%\Nexum\fan-manual.flag`
//! like any other start.

#[cfg(not(debug_assertions))]
compile_error!("the `devtest` feature is for local debug builds only (tools/dev/README.md)");

use std::os::windows::io::IntoRawHandle;

use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::System::Console::{SetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::UI::WindowsAndMessaging::{
    IsIconic, SetWindowPos, ShowWindow, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
};

/// The identifier of the test build (tools/dev/tauri.devtest.conf.json).
pub const IDENTIFIER: &str = "net.nexum.monitor.devtest";

/// How the main window is shown, from `NEXUM_DEVTEST_SHOW`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShowMode {
    /// Not set (or unknown): show and focus like the released app.
    Normal,
    /// `noactivate`: on top of the other windows, without the keyboard focus.
    NoActivate,
    /// `background`: behind every other window, without the keyboard focus.
    Background,
}

fn show_mode(value: Option<&str>) -> ShowMode {
    match value.map(str::trim) {
        Some(v) if v.eq_ignore_ascii_case("noactivate") => ShowMode::NoActivate,
        Some(v) if v.eq_ignore_ascii_case("background") => ShowMode::Background,
        _ => ShowMode::Normal,
    }
}

/// Stops the process unless this is the isolated, non-elevated test build. Runs first thing in
/// `run()`: before the single-instance plugin, before any file is opened.
pub fn guard(identifier: &str) {
    log_to_file();
    if identifier != IDENTIFIER {
        eprintln!(
            "[nexum devtest] built with identifier '{identifier}', expected '{IDENTIFIER}'. \
             Build with tools/dev/devtest.ps1 (it passes tools/dev/tauri.devtest.conf.json)."
        );
        std::process::exit(64);
    }
    if crate::system_info::is_admin() {
        eprintln!("[nexum devtest] refusing to run with administrator rights. Start it from a normal shell.");
        std::process::exit(65);
    }
    eprintln!(
        "[nexum devtest] identifier {IDENTIFIER}, data folder name {}, pid {}",
        crate::util::DATA_DIR,
        std::process::id()
    );
}

/// Sends this process's stderr and stdout to the file named by `NEXUM_DEVTEST_LOG` (replaced
/// on every start). The build has no console, and tools/dev starts it without handing it any
/// handle of its own, so this is where `eprintln!` and the sensor service's log lines go.
fn log_to_file() {
    let Some(path) = std::env::var_os("NEXUM_DEVTEST_LOG")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
    else {
        return;
    };
    let Ok(file) = std::fs::File::create(&path) else {
        return;
    };
    // The handle lives as long as the process: std looks the standard handles up on each write.
    let handle = HANDLE(file.into_raw_handle() as _);
    // SAFETY: `handle` is a valid, open file handle owned by this process and never closed.
    unsafe {
        let _ = SetStdHandle(STD_ERROR_HANDLE, handle);
        let _ = SetStdHandle(STD_OUTPUT_HANDLE, handle);
    }
}

/// Shows the main window without giving it the keyboard focus when `NEXUM_DEVTEST_SHOW` asks
/// for that. Returns `false` when the caller should show and focus it the normal way.
pub fn show(window: &tauri::WebviewWindow) -> bool {
    let mode = show_mode(std::env::var("NEXUM_DEVTEST_SHOW").ok().as_deref());
    if mode == ShowMode::Normal {
        return false;
    }
    let Ok(raw) = window.hwnd() else {
        return false;
    };
    let hwnd = HWND(raw.0 as _);
    // SAFETY: `hwnd` is this process's own main window; both calls only change how it is shown.
    unsafe {
        if IsIconic(hwnd).as_bool() || mode == ShowMode::NoActivate {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        if mode == ShowMode::Background {
            let _ = SetWindowPos(
                hwnd,
                HWND_BOTTOM,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
    }
    true
}

/// Quits Nexum the normal way (the path of the tray's Quit, so the sensor service is shut down
/// in order) once the file named by `NEXUM_DEVTEST_QUIT_FILE` exists. tools/dev stops the
/// build this way instead of killing it.
pub fn watch_quit_file(app: &tauri::AppHandle) {
    let Some(path) = std::env::var_os("NEXUM_DEVTEST_QUIT_FILE")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
    else {
        return;
    };
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("nexum-devtest-quit".into())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(250));
            if path.exists() {
                eprintln!("[nexum devtest] quit file found, quitting");
                crate::quit(&app);
                return;
            }
        });
    if let Err(e) = spawned {
        eprintln!("[nexum devtest] quit watcher unavailable: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn show_mode_is_normal_unless_asked() {
        assert_eq!(show_mode(None), ShowMode::Normal);
        assert_eq!(show_mode(Some("")), ShowMode::Normal);
        assert_eq!(show_mode(Some("1")), ShowMode::Normal);
        assert_eq!(show_mode(Some("noactivate")), ShowMode::NoActivate);
        assert_eq!(show_mode(Some(" Background ")), ShowMode::Background);
    }

    #[test]
    fn the_test_build_has_its_own_names() {
        assert_ne!(IDENTIFIER, "net.nexum.monitor");
        assert_eq!(crate::util::DATA_DIR, "NexumDevTest");
    }
}
