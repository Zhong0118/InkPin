// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Windows Run-key autostart launches with System32 as CWD; anchor it to the app folder.
    #[cfg(all(windows, not(debug_assertions)))]
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let _ = std::env::set_current_dir(dir);
        }
    }

    pinnote_lib::run()
}
