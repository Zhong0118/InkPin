use std::{
    fs::OpenOptions,
    io::{self, Write},
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, WebviewWindow};

const MAX_BYTES: u64 = 128 * 1024;
static LOG_LOCK: Mutex<()> = Mutex::new(());

fn append(path: &Path, message: &str) -> io::Result<()> {
    let _guard = LOG_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let message: String = message
        .chars()
        .take(1024)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let line = format!("{time} pid={} {message}\n", std::process::id());
    // Windows append handles lack FILE_WRITE_DATA, required for truncation.
    let mut file = if path
        .metadata()
        .is_ok_and(|m| m.len() + line.len() as u64 > MAX_BYTES)
    {
        std::fs::File::create(path)?
    } else {
        OpenOptions::new().create(true).append(true).open(path)?
    };
    file.write_all(line.as_bytes())
}

pub fn log(app: &AppHandle, message: impl AsRef<str>) {
    if let Ok(path) = crate::data_file(app, "startup-diag.log") {
        let _ = append(&path, message.as_ref());
    }
}

pub fn startup(app: &AppHandle) {
    log(
        app,
        format!(
            "startup version={} argc={} hidden={} exe={:?} cwd={:?}",
            app.package_info().version,
            std::env::args_os().len(),
            crate::startup_hidden(),
            std::env::current_exe().ok(),
            std::env::current_dir().ok()
        ),
    );
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::{
            GetStartupInfoW, STARTF_USESHOWWINDOW, STARTUPINFOW,
        };
        let mut info = STARTUPINFOW::default();
        unsafe { GetStartupInfoW(&mut info) };
        log(
            app,
            format!(
                "STARTUPINFO useShowWindow={} wShowWindow={}",
                info.dwFlags.contains(STARTF_USESHOWWINDOW),
                info.wShowWindow
            ),
        );
    }
}

pub fn window(win: &WebviewWindow, event: &str) {
    let label = match win.label() {
        "main" => "main",
        "center-dock" => "center-dock",
        _ => "other",
    };
    #[cfg(windows)]
    let state = {
        use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};
        win.hwnd()
            .ok()
            .map(|hwnd| unsafe { (IsWindowVisible(hwnd).as_bool(), IsIconic(hwnd).as_bool()) })
    };
    #[cfg(not(windows))]
    let state = win.is_visible().ok().zip(win.is_minimized().ok());
    let size = win.inner_size().ok().map(|s| (s.width, s.height));
    let state = state.map_or_else(
        || "visibility=unknown".into(),
        |(visible, iconic)| format!("visible={visible} iconic={iconic}"),
    );
    log(
        win.app_handle(),
        format!("{event} window={label} {state} inner_size={size:?}"),
    );
}

// Never accept free-form webview text, URLs, titles or error messages.
fn allowed_event(event: &str, detail: &str) -> bool {
    matches!(
        (event, detail),
        ("startup_hidden", "true" | "false" | "unknown")
            | ("saved_mode", "window" | "bar" | "handle")
            | (
                "restore",
                "hidden"
                    | "unknown"
                    | "window"
                    | "bar"
                    | "handle"
                    | "reveal"
                    | "deferred"
                    | "error"
            )
            | (
                "dom",
                "missing" | "hidden" | "zero_size" | "transparent" | "ok"
            )
    )
}

#[tauri::command]
pub fn log_startup_event(app: AppHandle, event: String, detail: String) {
    if allowed_event(&event, &detail) {
        log(&app, format!("center {event}={detail}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn writes_single_bounded_lines_and_truncates_before_overflow() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("startup-diag.log");
        append(&path, "startup\nready").unwrap();
        append(&path, &"墨".repeat(5000)).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("startup ready"));
        assert_eq!(text.lines().count(), 2);
        assert!(text.len() < 4096);
        fs::write(&path, vec![b'x'; MAX_BYTES as usize - 1]).unwrap();
        append(&path, "after rotation").unwrap();
        let text = fs::read_to_string(path).unwrap();
        assert!(text.len() < 100);
        assert!(text.ends_with("after rotation\n"));
    }

    #[test]
    fn webview_diagnostics_reject_free_form_input() {
        assert!(allowed_event("saved_mode", "bar"));
        assert!(allowed_event("dom", "ok"));
        assert!(!allowed_event("dom", "ok\nprivate draft"));
        assert!(!allowed_event("note_title", "window"));
    }
}
