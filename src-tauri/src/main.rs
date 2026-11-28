// Prevents an additional console window on Windows in release builds, and in the local test
// build (cargo feature `devtest`, tools/dev/README.md), which is started without a console.
#![cfg_attr(
    any(not(debug_assertions), feature = "devtest"),
    windows_subsystem = "windows"
)]

fn main() {
    nexum_lib::run()
}
