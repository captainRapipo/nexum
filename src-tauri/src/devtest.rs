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
//! * it must not take the keyboard from the person at the PC ("Focus" in tools/dev/README.md):
//!   [`guard`] refuses to start a build that Windows would let come to the front, [`show`]
//!   leaves out the call that asks for the foreground, [`keep_focus_away`] keeps the window
//!   behind the others, and the test config creates the window with `focus: false`, so the
//!   WebView does not move the focus into itself when it is created;
//! * the build cannot be mistaken for an installed Nexum: [`mark`] gives the window the title
//!   [`WINDOW_TITLE`] and a grey icon, the tray icon is grey too and its tooltip starts with
//!   [`TRAY_PREFIX`];
//! * diagnostics (stderr) can go to the file named by `NEXUM_DEVTEST_LOG`, and [`note`] writes
//!   down who asked the build to close or quit;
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
    AllowSetForegroundWindow, GetForegroundWindow, SetWindowPos, HWND_BOTTOM, HWND_TOP, SC_CLOSE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, WINDOWPOS, WM_ACTIVATE, WM_ACTIVATEAPP, WM_CLOSE, WM_ENDSESSION, WM_KILLFOCUS,
    WM_MOUSEACTIVATE, WM_NCACTIVATE, WM_QUERYENDSESSION, WM_SETFOCUS, WM_SHOWWINDOW, WM_SYSCOMMAND,
    WM_WINDOWPOSCHANGED, WM_WINDOWPOSCHANGING,
};

/// The identifier of the test build (tools/dev/tauri.devtest.conf.json).
pub const IDENTIFIER: &str = "net.nexum.monitor.devtest";

/// Title of the test window (taskbar, Alt+Tab, window lists): never just "Nexum", so neither a
/// person nor a script can take it for the installed app.
pub const WINDOW_TITLE: &str = "Nexum test build";

/// What the tray tooltip of the test build starts with.
pub const TRAY_PREFIX: &str = "TEST BUILD";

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
    if env_show_mode() != ShowMode::Normal && may_take_foreground() {
        eprintln!(
            "[nexum devtest] refusing to start: Windows would let this process take the keyboard \
             focus (it was started from the application in front). Start it with \
             tools/dev/devtest.ps1, which starts it outside the terminal's process tree, or use \
             -Show normal on a PC nobody else is using."
        );
        std::process::exit(66);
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

/// True when Windows would let this process bring a window to the front right now.
///
/// Windows gives that right to a process started from the application the person is working in
/// (it looks up the chain of parent processes), and to a process another one names with
/// `AllowSetForegroundWindow`, which is what a second launch does for the running instance. A
/// process that has the right comes to the front with the first window it activates, and
/// showing, restoring or maximising a window activates it: no window style and no answer to a
/// window message prevents that (measured: `WS_EX_NOACTIVATE` does not, and neither does adding
/// `SWP_NOACTIVATE` in `WM_WINDOWPOSCHANGING`). Without the right, the same activation stays
/// inside the process: the window is the active one of its own thread, never the foreground
/// window. So the test build does not start with the right.
///
/// The question is asked with `AllowSetForegroundWindow` for this very process: the call
/// succeeds only for a process that may set the foreground window itself, and names nobody else.
fn may_take_foreground() -> bool {
    // SAFETY: a plain call with this process's own id.
    unsafe { AllowSetForegroundWindow(std::process::id()) }.is_ok()
}

/// Subclass id of [`window_guard_proc`] (any value this process uses for nothing else).
const WINDOW_GUARD_ID: usize = 0x4E58_4454;

/// Bits of the reference data of [`window_guard_proc`].
const GUARD_NO_FOCUS: usize = 1;
const GUARD_BACKGROUND: usize = 2;
const GUARD_TRACE: usize = 4;

/// Installs the test build's window procedure on the main window. Call once, from `setup` (the
/// window's own thread), before the window is shown for the first time.
///
/// Always: a line in the log when Windows or another program asks the window to close or the
/// session ends, and when the window becomes active (see [`note`]).
///
/// When `NEXUM_DEVTEST_SHOW` asks for it (`background` or `noactivate`): every position change
/// of the window is answered with "do not activate" and, in `background` mode, "stay behind
/// every other window" (`WM_WINDOWPOSCHANGING`). That keeps the window where it is in the
/// z-order whatever Nexum does to it (show, maximise, restore, a second start). It does not
/// keep Windows from activating the window when it is shown: what keeps the keyboard away is
/// that the process has no right to the foreground ([`guard`]), so the activation stays inside
/// the process, and that [`show`] never asks for the foreground.
///
/// The code paths under test stay the released ones, and so do the window's styles.
/// tools/dev/devtest.ps1 checks the result after every start and quits the build at once if it
/// has the foreground all the same.
pub fn keep_focus_away(app: &tauri::AppHandle) {
    let mode = env_show_mode();
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else {
        return;
    };
    let Ok(raw) = window.hwnd() else {
        return;
    };
    let mut data = match mode {
        ShowMode::Normal => 0,
        ShowMode::NoActivate => GUARD_NO_FOCUS,
        ShowMode::Background => GUARD_NO_FOCUS | GUARD_BACKGROUND,
    };
    if std::env::var_os("NEXUM_DEVTEST_TRACE").is_some() {
        data |= GUARD_TRACE;
    }
    // SAFETY: called on the thread that owns the window, for this process's own window; the
    // procedure is a plain function that lives as long as the process.
    let installed = unsafe { SetWindowSubclass(HWND(raw.0 as _), Some(window_guard_proc), WINDOW_GUARD_ID, data) };
    if !installed.as_bool() {
        eprintln!("[nexum devtest] the window guard could not be installed");
    }
}

/// See [`keep_focus_away`]. `data` holds the `GUARD_*` bits.
unsafe extern "system" fn window_guard_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    data: usize,
) -> LRESULT {
    if data & GUARD_TRACE != 0 {
        trace(hwnd, msg, wparam, lparam);
    }
    match msg {
        WM_WINDOWPOSCHANGING if data & GUARD_NO_FOCUS != 0 && lparam.0 != 0 => {
            // SAFETY: for this message lparam points to the WINDOWPOS the system is about to apply.
            let pos = &mut *(lparam.0 as *mut WINDOWPOS);
            pos.flags |= SWP_NOACTIVATE;
            if data & GUARD_BACKGROUND != 0 {
                pos.hwndInsertAfter = HWND_BOTTOM;
                pos.flags &= !SWP_NOZORDER;
            }
        }
        // Low word of wparam: 0 = deactivated, 1 = activated, 2 = activated by a mouse click.
        WM_ACTIVATE if wparam.0 & 0xFFFF != 0 => {
            if wparam.0 & 0xFFFF == 2 {
                note("the window became active by a mouse click on it");
            } else if GetForegroundWindow() == hwnd {
                note(if data & GUARD_NO_FOCUS != 0 {
                    "THE WINDOW TOOK THE KEYBOARD: it is the foreground window (it must not be in this show mode)"
                } else {
                    "the window is the foreground window"
                });
            } else {
                note("the window is the active one inside this process only (not the foreground window)");
            }
        }
        // These come from outside the app: Alt+F4, the taskbar, the system menu, another program.
        // The caption button and the tray menu of Nexum do not send them.
        WM_CLOSE => note("close asked by a window message (Alt+F4, taskbar, system menu or another program)"),
        WM_SYSCOMMAND if wparam.0 & 0xFFF0 == SC_CLOSE as usize => note("system command Close (Alt+F4, taskbar or system menu)"),
        WM_QUERYENDSESSION => note("Windows asks whether the session may end (sign-out, shutdown or an installer)"),
        WM_ENDSESSION if wparam.0 != 0 => note("Windows ends the session"),
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// `NEXUM_DEVTEST_TRACE`: every message of the main window that has to do with showing,
/// activation and the focus, as it arrives (before the guard changes anything).
unsafe fn trace(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) {
    let name = match msg {
        WM_SHOWWINDOW => "WM_SHOWWINDOW",
        WM_WINDOWPOSCHANGING => "WM_WINDOWPOSCHANGING",
        WM_WINDOWPOSCHANGED => "WM_WINDOWPOSCHANGED",
        WM_ACTIVATE => "WM_ACTIVATE",
        WM_NCACTIVATE => "WM_NCACTIVATE",
        WM_ACTIVATEAPP => "WM_ACTIVATEAPP",
        WM_SETFOCUS => "WM_SETFOCUS",
        WM_KILLFOCUS => "WM_KILLFOCUS",
        WM_MOUSEACTIVATE => "WM_MOUSEACTIVATE",
        WM_SYSCOMMAND => "WM_SYSCOMMAND",
        _ => return,
    };
    let flags = if (msg == WM_WINDOWPOSCHANGING || msg == WM_WINDOWPOSCHANGED) && lparam.0 != 0 {
        // SAFETY: for these two messages lparam points to a WINDOWPOS.
        format!(" swp flags {:#06x}", (*(lparam.0 as *const WINDOWPOS)).flags.0)
    } else {
        String::new()
    };
    note(&format!(
        "trace {name} w={:#x} l={:#x}{flags} foreground={}",
        wparam.0,
        lparam.0,
        GetForegroundWindow() == hwnd
    ));
}

/// One line in the test build's log with the time of day (UTC), so a quit nobody ordered can be
/// traced: `lib.rs` calls this where the tray menu, a close request, a second launch and the exit
/// event arrive. A diagnostic line, never shown to the user.
pub fn note(what: &str) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() % 86_400;
    eprintln!(
        "[nexum devtest] {:02}:{:02}:{:02}.{:03}Z {what}",
        secs / 3600,
        secs / 60 % 60,
        secs % 60,
        now.subsec_millis()
    );
}

/// The two run events that end the build, for the log (see [`note`]).
pub fn note_run_event(event: &tauri::RunEvent) {
    match event {
        tauri::RunEvent::ExitRequested { code, .. } => note(&format!(
            "exit requested ({})",
            match code {
                Some(c) => format!("by the app, code {c}"),
                None => "the last window closed".to_string(),
            }
        )),
        tauri::RunEvent::Exit => note("exit: shutting the sensor service down"),
        _ => {}
    }
}

/// The app icon in grey, for the tray and the window of the test build.
pub fn grey_icon(icon: &tauri::image::Image<'_>) -> tauri::image::Image<'static> {
    let mut rgba = icon.rgba().to_vec();
    for px in rgba.chunks_exact_mut(4) {
        let luma = (u32::from(px[0]) * 299 + u32::from(px[1]) * 587 + u32::from(px[2]) * 114) / 1000;
        px[0] = luma as u8;
        px[1] = luma as u8;
        px[2] = luma as u8;
    }
    tauri::image::Image::new_owned(rgba, icon.width(), icon.height())
}

/// The tray tooltip of the test build: the released text behind [`TRAY_PREFIX`], inside the
/// 127 UTF-16 units Windows shows.
pub fn tray_tooltip(text: &str) -> String {
    let mut out = String::new();
    let mut units = 0;
    for c in format!("{TRAY_PREFIX} \u{b7} {text}").chars() {
        units += c.len_utf16();
        if units > 127 {
            break;
        }
        out.push(c);
    }
    out
}

/// Gives the main window the title and the grey icon of the test build. Call once, from `setup`.
pub fn mark(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else {
        return;
    };
    let _ = window.set_title(WINDOW_TITLE);
    if let Some(icon) = app.default_window_icon() {
        let _ = window.set_icon(grey_icon(icon));
    }
}

/// Shows the main window without giving it the keyboard focus when `NEXUM_DEVTEST_SHOW` asks
/// for that. Returns `false` when the caller should show and focus it the normal way.
///
/// The window is shown through Tauri, like the released app does, so the window library knows
/// it is visible (a window shown behind its back is hidden again by the next maximise). What is
/// left out is `set_focus`, which asks for the foreground (and, when Windows refuses, presses
/// the Alt key to get it). Showing still makes the window the active one of its own thread;
/// see [`guard`] for why that cannot reach the keyboard.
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
                note("quit asked by tools/dev (quit file found)");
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
        assert_ne!(WINDOW_TITLE, "Nexum");
        assert!(tray_tooltip("Nexum").starts_with(TRAY_PREFIX));
        assert_ne!(tray_tooltip("Nexum"), "Nexum");
    }

    #[test]
    fn the_tray_tooltip_fits_the_windows_limit() {
        let long = "x".repeat(300);
        assert_eq!(tray_tooltip(&long).encode_utf16().count(), 127);
        assert_eq!(tray_tooltip("Nexum"), format!("{TRAY_PREFIX} \u{b7} Nexum"));
    }

    #[test]
    fn the_grey_icon_keeps_size_and_alpha() {
        let icon = tauri::image::Image::new_owned(vec![200, 16, 46, 255, 255, 255, 255, 128], 2, 1);
        let grey = grey_icon(&icon);
        assert_eq!((grey.width(), grey.height()), (2, 1));
        let px = grey.rgba();
        assert!(px[0] == px[1] && px[1] == px[2], "no colour left");
        assert_eq!((px[3], px[7]), (255, 128));
        assert_eq!(&px[4..7], &[255, 255, 255]);
    }

    /// The test window is the released window: the test config may differ from
    /// `tauri.conf.json` only in what keeps it apart and out of the way.
    #[test]
    fn the_test_window_is_the_released_window() {
        let shipped: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let test: serde_json::Value =
            serde_json::from_str(include_str!("../../tools/dev/tauri.devtest.conf.json")).expect("tauri.devtest.conf.json");
        let mut shipped_window = shipped["app"]["windows"][0].as_object().expect("shipped window").clone();
        let mut test_window = test["app"]["windows"][0].as_object().expect("test window").clone();
        assert_eq!(test["app"]["windows"].as_array().map(Vec::len), Some(1));
        assert_eq!(test_window.remove("title"), Some(serde_json::Value::from(WINDOW_TITLE)));
        assert_eq!(test_window.remove("focus"), Some(serde_json::Value::from(false)));
        shipped_window.remove("title");
        assert_eq!(shipped_window.remove("focus"), None, "the released window takes the focus (the default)");
        assert_eq!(test_window, shipped_window);
    }
}
