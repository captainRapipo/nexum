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
//! * [`show`] can show the window without taking the keyboard focus, and [`keep_focus_away`]
//!   keeps every later change of the window (maximise, restore, a second start) from taking it;
//! * diagnostics (stderr) can go to the file named by `NEXUM_DEVTEST_LOG`;
//! * [`watch_quit_file`] lets tools/dev stop the build through the normal quit path.
//!
//! The sensor service is the normal one. Without administrator rights it never writes to
//! hardware and never deletes the fan flag; it reads `%ProgramData%\Nexum\fan-manual.flag`
//! like any other start.

#[cfg(not(debug_assertions))]
compile_error!("the `devtest` feature is for local debug builds only (tools/dev/README.md)");

use std::os::windows::io::IntoRawHandle;

use tauri::Manager;
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Console::{SetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, HWND_BOTTOM, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
    WINDOWPOS, WM_WINDOWPOSCHANGING,
};

/// The identifier of the test build (tools/dev/tauri.devtest.conf.json).
pub const IDENTIFIER: &str = "net.nexum.monitor.devtest";

/// How the main window is shown, from `NEXUM_DEVTEST_SHOW`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShowMode {
    /// Not set (or unknown): show and focus like the released app.
    Normal,
    /// `noactivate`: without the keyboard focus, as high as Windows lets a program in the
    /// background go (under the active window).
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

fn env_show_mode() -> ShowMode {
    show_mode(std::env::var("NEXUM_DEVTEST_SHOW").ok().as_deref())
}

/// Subclass id of [`focus_guard_proc`] (any value this process uses for nothing else).
const FOCUS_GUARD_ID: usize = 0x4E58_4454;

/// When `NEXUM_DEVTEST_SHOW` asks for it, makes the main window unable to take the keyboard focus
/// or come to the front by anything Nexum itself does to it: showing, maximising, restoring, a
/// second start that activates the running instance. Every one of these reaches Windows as a
/// position change, and the window answers `WM_WINDOWPOSCHANGING` by adding "do not activate"
/// (and, in `background` mode, "stay behind every other window"). The code paths under test
/// stay the released ones; only their last step loses the activation. A click by the person at
/// the PC still activates the window. Call once, from `setup` (the window's own thread).
pub fn keep_focus_away(app: &tauri::AppHandle) {
    let mode = env_show_mode();
    if mode == ShowMode::Normal {
        return;
    }
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else {
        return;
    };
    let Ok(raw) = window.hwnd() else {
        return;
    };
    let background = usize::from(mode == ShowMode::Background);
    // SAFETY: called on the thread that owns the window, for this process's own window; the
    // procedure is a plain function that lives as long as the process.
    let installed = unsafe { SetWindowSubclass(HWND(raw.0 as _), Some(focus_guard_proc), FOCUS_GUARD_ID, background) };
    if !installed.as_bool() {
        eprintln!("[nexum devtest] the focus guard could not be installed");
    }
}

/// See [`keep_focus_away`]. `background` is 1 in `background` mode.
unsafe extern "system" fn focus_guard_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    background: usize,
) -> LRESULT {
    if msg == WM_WINDOWPOSCHANGING && lparam.0 != 0 {
        // SAFETY: for this message lparam points to the WINDOWPOS the system is about to apply.
        let pos = &mut *(lparam.0 as *mut WINDOWPOS);
        pos.flags |= SWP_NOACTIVATE;
        if background != 0 {
            pos.hwndInsertAfter = HWND_BOTTOM;
            pos.flags &= !SWP_NOZORDER;
        }
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Shows the main window without giving it the keyboard focus when `NEXUM_DEVTEST_SHOW` asks
/// for that. Returns `false` when the caller should show and focus it the normal way.
///
/// The window is shown through Tauri, like the released app does, so the window library knows
/// it is visible (a window shown behind its back is hidden again by the next maximise). What is
/// left out is `set_focus`, which would take the foreground; [`keep_focus_away`] takes the
/// activation out of the show itself.
pub fn show(window: &tauri::WebviewWindow) -> bool {
    let mode = env_show_mode();
    if mode == ShowMode::Normal {
        return false;
    }
    let _ = window.unminimize();
    let _ = window.show();
    if mode == ShowMode::NoActivate {
        // A window shown without activation stays where it was in the z-order: ask for the top
        // (still without the focus). Windows gives a program in the background the place under
        // the active window. `background` mode is kept at the bottom by the focus guard.
        if let Ok(raw) = window.hwnd() {
            // SAFETY: this process's own main window; position, size and focus are not changed.
            unsafe {
                let _ = SetWindowPos(HWND(raw.0 as _), HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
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
