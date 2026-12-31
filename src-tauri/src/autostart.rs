use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, PartialEq, Eq, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum StartupApproval {
    #[cfg(any(windows, test))]
    Enabled,
    #[cfg(any(windows, test))]
    Disabled,
    Missing,
    #[cfg(any(windows, test))]
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    registered: bool,
    command_matches: bool,
    approved: StartupApproval,
    // Unknown reads must not overwrite the last known setting.
    effective: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    win32_error: Option<i32>,
    can_open_system_settings: bool,
}

#[cfg(any(windows, test))]
const MAX_RUN_COMMAND_CHARS: usize = 260;

#[cfg(any(windows, test))]
fn format_windows_run_command(exe_path: &str, args: &[&str]) -> Result<String, String> {
    if exe_path.trim().is_empty() || exe_path.contains(['"', '\0']) {
        return Err("程序路径无效，请检查安装位置".into());
    }
    let mut command = format!("\"{exe_path}\"");
    for arg in args {
        command.push(' ');
        command.push_str(arg);
    }
    if command.encode_utf16().count() > MAX_RUN_COMMAND_CHARS {
        return Err("启动命令超过 Windows 的 260 字符限制，请缩短安装路径".into());
    }
    Ok(command)
}

#[cfg(any(windows, test))]
fn windows_run_command_matches(actual: &str, expected_exe: &str, required_arg: &str) -> bool {
    let actual = actual.trim();
    if expected_exe.trim().is_empty()
        || actual.contains('\0')
        || actual.encode_utf16().count() > MAX_RUN_COMMAND_CHARS
    {
        return false;
    }
    let expected = expected_exe.to_lowercase();
    let args = if let Some(quoted) = actual.strip_prefix('"') {
        let Some((exe, args)) = quoted.split_once('"') else {
            return false;
        };
        if exe.to_lowercase() != expected || !args.starts_with([' ', '\t']) {
            return false;
        }
        args
    } else {
        // Older releases wrote an unquoted path, which can itself contain spaces.
        let Some((end, _)) = actual
            .match_indices([' ', '\t'])
            .find(|(i, _)| actual[..*i].to_lowercase() == expected)
        else {
            return false;
        };
        &actual[end..]
    };
    // Do not mistake text within another quoted argument for a startup flag.
    let mut quoted = false;
    args.split(|c: char| {
        if c == '"' {
            quoted = !quoted;
        }
        !quoted && matches!(c, ' ' | '\t')
    })
    .any(|arg| {
        arg == required_arg
            || arg.strip_prefix('"').and_then(|a| a.strip_suffix('"')) == Some(required_arg)
    })
}

#[cfg(any(windows, test))]
fn parse_startup_approved(bytes: &[u8]) -> StartupApproval {
    if bytes.len() < 12 {
        return StartupApproval::Unknown;
    }
    match u32::from_le_bytes(bytes[..4].try_into().unwrap()) {
        2 | 6 => StartupApproval::Enabled,
        3 | 7 => StartupApproval::Disabled,
        _ => StartupApproval::Unknown,
    }
}

#[cfg(any(windows, test))]
fn verified_status(
    registered: bool,
    command_matches: bool,
    approved: StartupApproval,
    modified: bool,
) -> AutostartStatus {
    use StartupApproval::*;
    let effective = match (registered && command_matches, approved) {
        (false, _) | (_, Disabled) => Some(false),
        (true, Unknown) => None,
        (true, Enabled | Missing) => Some(true),
    };
    let reason = if modified {
        Some("启动项写入后被其他程序修改，请检查系统启动项管理")
    } else if !registered {
        None
    } else if !command_matches {
        Some("启动项指向旧版本或缺少隐藏启动参数，请重新开启以更新")
    } else {
        match approved {
            Disabled => Some("任务管理器已禁用 PinNote，请在系统启动项中启用"),
            Unknown => Some("无法识别 Windows 启动项状态，请检查任务管理器中的 PinNote"),
            Enabled | Missing => None,
        }
    };
    AutostartStatus {
        registered,
        command_matches,
        approved,
        effective,
        reason: reason.map(String::from),
        win32_error: None,
        can_open_system_settings: true,
    }
}

#[cfg(windows)]
mod registry {
    use super::*;
    use std::io::{self, ErrorKind};
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_BINARY, REG_SZ},
        types::FromRegValue,
        RegKey, RegValue,
    };

    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const APPROVED: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    const NAME: &str = "PinNote";
    const HIDDEN: &str = "--hidden";

    fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
        match result {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            other => other.map(Some),
        }
    }

    fn read(path: &str) -> io::Result<Option<RegValue>> {
        optional(
            RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(path, KEY_QUERY_VALUE)
                .and_then(|key| key.get_raw_value(NAME)),
        )
    }

    fn approval(value: Option<&RegValue>) -> StartupApproval {
        match value {
            None => StartupApproval::Missing,
            Some(v) if v.vtype == REG_BINARY => parse_startup_approved(&v.bytes),
            Some(_) => StartupApproval::Unknown,
        }
    }

    fn write(command: Option<&str>) -> io::Result<()> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let Some(command) = command else {
            optional(
                hkcu.open_subkey_with_flags(RUN, KEY_SET_VALUE)
                    .and_then(|key| key.delete_value(NAME)),
            )?;
            return Ok(());
        };
        let (run, _) = hkcu.create_subkey_with_flags(RUN, KEY_SET_VALUE)?;
        run.set_value(NAME, &command)?;
        // Only an explicit enable may reset a known disabled approval.
        if approval(read(APPROVED)?.as_ref()) == StartupApproval::Disabled {
            hkcu.open_subkey_with_flags(APPROVED, KEY_SET_VALUE)?
                .set_raw_value(
                    NAME,
                    &RegValue {
                        bytes: vec![2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                        vtype: REG_BINARY,
                    },
                )?;
        }
        Ok(())
    }

    pub(super) fn status(app: &AppHandle, requested: Option<bool>) -> AutostartStatus {
        let exe = std::env::current_exe().and_then(|p| {
            p.into_os_string()
                .into_string()
                .map_err(|_| io::Error::new(ErrorKind::InvalidData, "invalid executable path"))
        });
        let expected = exe
            .as_ref()
            .ok()
            .filter(|_| requested == Some(true))
            .map(|path| format_windows_run_command(path, &[HIDDEN]))
            .transpose();
        let error = match (requested, &expected) {
            (Some(false), _) => write(None).err(),
            (Some(true), Ok(Some(command))) => write(Some(command)).err(),
            _ => None,
        };

        // Re-read both keys even when a write only partially succeeded.
        let run = read(RUN);
        let approved_value = read(APPROVED);
        let value = approved_value.as_ref().ok().and_then(Option::as_ref);
        let dword = value
            .filter(|v| v.vtype == REG_BINARY)
            .and_then(|v| v.bytes.get(..4))
            .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()));
        let approved = if approved_value.is_err() {
            StartupApproval::Unknown
        } else {
            approval(value)
        };
        let command = run.as_ref().ok().and_then(Option::as_ref);
        let actual = command
            .filter(|v| v.vtype == REG_SZ)
            .and_then(|v| String::from_reg_value(v).ok());
        let matches = actual
            .as_ref()
            .zip(exe.as_ref().ok())
            .is_some_and(|(cmd, path)| windows_run_command_matches(cmd, path, HIDDEN));
        let modified = match (requested, &expected) {
            (Some(false), _) => command.is_some(),
            (Some(true), Ok(Some(wanted))) => actual.as_ref() != Some(wanted),
            _ => false,
        };
        let mut status = verified_status(command.is_some(), matches, approved, modified);
        if run.is_err() || exe.is_err() {
            status.effective = None;
        }
        if let Some(e) = error
            .as_ref()
            .or(run.as_ref().err())
            .or(approved_value.as_ref().err())
            .or(exe.as_ref().err())
        {
            status.win32_error = e.raw_os_error();
            status.reason = Some(if e.kind() == ErrorKind::PermissionDenied {
                "访问被拒绝，请检查 Windows 启动项权限或联系管理员".into()
            } else {
                "无法读写 Windows 启动项，请检查系统设置后重试".into()
            });
        } else if let Err(reason) = expected {
            status.reason = Some(reason);
        }
        let registered = status.registered;
        let write_error = error.and_then(|e| e.raw_os_error());
        let run_error = run.err().and_then(|e| e.raw_os_error());
        let approval_error = approved_value.err().and_then(|e| e.raw_os_error());
        crate::diag::log(
            app,
            format!(
                "autostart requested={requested:?} registered={registered} match={matches} \
             approved={approved:?} dword={dword:?} modified={modified} write_error={write_error:?} \
             run_error={run_error:?} approval_error={approval_error:?}"
            ),
        );
        status
    }
}

#[cfg(windows)]
use registry::status;

#[cfg(not(windows))]
fn status(app: &AppHandle, requested: Option<bool>) -> AutostartStatus {
    use tauri_plugin_autostart::ManagerExt;
    let launch = app.autolaunch();
    let write = match requested {
        Some(true) => launch.enable(),
        Some(false) => launch.disable(),
        None => Ok(()),
    };
    let effective = launch.is_enabled().ok();
    let enabled = effective == Some(true);
    let reason = if write.is_err() || effective.is_none() {
        Some("无法读写开机自启设置，请检查登录项权限后重试".into())
    } else if requested.is_some() && requested != effective {
        Some("系统登录项已更改，请检查系统设置".into())
    } else {
        None
    };
    crate::diag::log(
        app,
        format!(
            "autostart requested={requested:?} effective={effective:?} write_ok={}",
            write.is_ok()
        ),
    );
    AutostartStatus {
        registered: enabled,
        command_matches: enabled,
        approved: StartupApproval::Missing,
        effective,
        reason,
        win32_error: None,
        can_open_system_settings: false,
    }
}

#[tauri::command]
pub fn get_autostart_status(app: AppHandle) -> AutostartStatus {
    status(&app, None)
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> AutostartStatus {
    status(&app, Some(enabled))
}

#[tauri::command]
pub fn open_startup_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        tauri_plugin_opener::open_url("ms-settings:startupapps", None::<&str>)
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    Err("仅 Windows 支持打开系统启动项".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use StartupApproval::*;

    #[test]
    fn quotes_executable_and_counts_utf16_units() {
        assert_eq!(
            format_windows_run_command(r"C:\驻墨 App\pinnote.exe", &["--hidden"]).unwrap(),
            r#""C:\驻墨 App\pinnote.exe" --hidden"#
        );
        for path in ["", "  ", "a\"b", "a\0b"] {
            assert!(format_windows_run_command(path, &[]).is_err());
        }
        let path = "a".repeat(249);
        assert_eq!(
            format_windows_run_command(&path, &["--hidden"])
                .unwrap()
                .len(),
            260
        );
        assert!(format_windows_run_command(&(path + "b"), &["--hidden"]).is_err());
        assert!(format_windows_run_command(&"𠀀".repeat(125), &["--hidden"]).is_err());
    }

    #[test]
    fn recognizes_only_the_current_executable_and_hidden_flag() {
        let exe = r"C:\Program Files\驻墨.exe";
        for command in [
            r#""c:\PROGRAM FILES\驻墨.exe" --hidden"#,
            r"C:\Program Files\驻墨.exe --other --hidden",
            r#""C:\Program Files\驻墨.exe" "--hidden""#,
        ] {
            assert!(windows_run_command_matches(command, exe, "--hidden"));
        }
        for command in [
            r#""C:\Program Files\驻墨.exe" --hidden2"#,
            r#""C:\Program Files\驻墨.exe" "text --hidden text""#,
            r"C:\Program Files\驻墨.exe.old --hidden",
            r#""C:\Old\驻墨.exe" --hidden"#,
            r#""C:\Program Files\驻墨.exe"--hidden"#,
            exe,
            "",
        ] {
            assert!(!windows_run_command_matches(command, exe, "--hidden"));
        }
    }

    #[test]
    fn approval_uses_the_full_dword_and_requires_a_complete_record() {
        for (code, expected) in [
            (2u32, Enabled),
            (6, Enabled),
            (3, Disabled),
            (7, Disabled),
            (0x102, Unknown),
            (0, Unknown),
        ] {
            let mut blob = [0; 12];
            blob[..4].copy_from_slice(&code.to_le_bytes());
            assert_eq!(parse_startup_approved(&blob), expected);
            blob[11] = 1;
            assert_eq!(parse_startup_approved(&blob), expected);
            assert_eq!(parse_startup_approved(&blob[..11]), Unknown);
        }
        assert_eq!(parse_startup_approved(&[]), Unknown);
    }

    #[test]
    fn frontend_status_preserves_unknown_and_win32_errors() {
        let mut status = verified_status(true, true, Unknown, false);
        status.win32_error = Some(5);
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json["commandMatches"], true);
        assert_eq!(json["approved"], "unknown");
        assert!(json["effective"].is_null());
        assert_eq!(json["win32Error"], 5);
        assert_eq!(json["canOpenSystemSettings"], true);
    }

    #[test]
    fn verification_distinguishes_missing_disabled_unknown_and_replaced() {
        assert_eq!(
            verified_status(true, true, Missing, false).effective,
            Some(true)
        );
        assert_eq!(
            verified_status(true, true, Disabled, false).effective,
            Some(false)
        );
        assert_eq!(verified_status(true, true, Unknown, false).effective, None);
        assert!(verified_status(false, false, Disabled, false)
            .reason
            .is_none());
        assert!(verified_status(true, false, Enabled, false)
            .reason
            .unwrap()
            .contains("旧版本"));
        assert!(verified_status(true, false, Enabled, true)
            .reason
            .unwrap()
            .contains("其他程序"));
    }
}
