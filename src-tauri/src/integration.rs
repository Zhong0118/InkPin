use crate::{atomic_write, data_file, notes, read_optional, NotesFileLock};
use crate::{integration_tools as query, CenterSelection, ShownDesktopNotes};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

struct Integration(Mutex<Live>);

#[derive(Default)]
struct Live {
    last_connected_at: Option<u64>,
    last_client: String,
    pending: Vec<Value>,
}

fn proposed_bytes(item: &Value) -> usize {
    ["title", "content"].iter().filter_map(|k| item["patch"][k].as_str()).map(str::len).sum()
}

impl Live {
    fn enqueue(&mut self, mut item: Value) -> Result<Value, String> {
        if self.pending.len() >= 16
            || self.pending.iter().map(proposed_bytes).sum::<usize>() + proposed_bytes(&item) > 4 * 1024 * 1024 {
            return Err("REVIEW_QUEUE_FULL: 请先处理已有请求或减小提案".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        item["reviewId"] = json!(id);
        item.as_object_mut().unwrap().remove("access");
        self.pending.push(item);
        Ok(json!({"pending":true,"reviewId":id,"message":"请在便签或设置 → 集成中预览并确认覆盖"}))
    }

    fn index(&self, id: &str) -> Result<usize, String> {
        self.pending.iter().position(|p| p["reviewId"] == id).ok_or_else(|| "覆盖请求已失效".into())
    }

    fn review(&mut self, id: &str, accept: bool, apply: impl FnOnce(Value) -> Result<(), String>) -> Result<(), String> {
        let index = self.index(id)?;
        if accept { apply(self.pending[index].clone())?; }
        self.pending.remove(index);
        Ok(())
    }
}

fn config(app: &AppHandle) -> Result<Value, String> {
    let raw = read_optional(data_file(app, "integration.json")?)?;
    match raw {
        Some(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
        None => Ok(json!({"enabled":false,"write":false,"scope":"selected"})),
    }
}

pub(crate) fn in_scope(settings: &Value, note: &Value) -> bool {
    match settings["scope"].as_str() {
        Some("all") => true,
        Some("active") => note["lifecycle"] == "active",
        Some("selected") if note["lifecycle"] == "active" => {
            settings["noteIds"].as_array().is_some_and(|ids| ids.contains(&note["id"])) ||
            settings["tags"].as_array().zip(note["tags"].as_array()).is_some_and(|(allowed, tags)| tags.iter().any(|t| allowed.contains(t)))
        }
        _ => false,
    }
}

fn tool(app: &AppHandle, request: &Value, settings: &Value, live: &mut Live) -> Result<Value, String> {
    if settings["enabled"] != true {
        return Err("INTEGRATION_DISABLED: 请在 InkPin 设置中启用集成".into());
    }
    let name = request["name"].as_str().ok_or("Missing tool name")?;
    let args = &request["arguments"];
    let state = app.state::<NotesFileLock>();
    let guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    let file = notes::load(app)?;
    let allowed = |n: &Value| in_scope(settings,n);
    let client = &live.last_client;
    let visible = file["notes"].as_object().unwrap().values().filter(|n| allowed(n));
    match name {
        "list_notes" | "search_notes" => return query::list_notes(visible, args, name == "search_notes"),
        "list_tasks" => return query::list_tasks(visible, args),
        "get_active_context" => {
            if !args.as_object().is_some_and(|a| a.is_empty()) { return Err("Expected no arguments".into()); }
            let selected = app.state::<CenterSelection>().0.lock().map_err(|_| "Cannot lock selection")?.clone();
            let shown = app.state::<ShownDesktopNotes>().0.lock().map_err(|_| "Cannot lock desktop")?.clone();
            return Ok(query::active_context(visible, selected.as_deref(), &shown));
        }
        _ => {}
    }
    if name == "create_note" {
        drop(guard);
        if settings["write"] != true {
            return Err("READ_ONLY: 未启用写入权限".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        if !matches!(settings["scope"].as_str(), Some("active" | "all")) {
            return Err("OUT_OF_SCOPE: 仅可操作已授权的便签".into());
        }
        let placement = match args.get("placement").and_then(Value::as_str) {
            Some("desktop") => "desktop",
            Some("center") | None => "center",
            Some(_) => return Err("placement must be 'center' or 'desktop'".into()),
        };
        let theme = match args.get("theme").and_then(Value::as_str) {
            Some(t)
                if matches!(
                    t,
                    "paper" | "cream" | "mint" | "rose" | "sky" | "grape" | "ink" | "custom"
                ) =>
            {
                t
            }
            None => "paper",
            Some(_) => return Err("Unsupported theme".into()),
        };
        let tags: Vec<String> = args
            .get("tags")
            .and_then(Value::as_array)
            .map(|list| {
                let mut seen = Vec::<String>::new();
                for item in list {
                    if let Some(raw) = item.as_str() {
                        let cleaned: String = raw.trim().trim_start_matches('#').trim().chars().take(20).collect();
                        if !cleaned.is_empty() && !seen.iter().any(|s| s.eq_ignore_ascii_case(&cleaned)) {
                            seen.push(cleaned);
                            if seen.len() >= 8 {
                                break;
                            }
                        }
                    }
                }
                seen
            })
            .unwrap_or_default();
        let mut note_payload = json!({
            "title": args["title"].as_str().unwrap_or(""),
            "content": args["content"].as_str().unwrap_or(""),
            "placement": placement,
            "theme": theme,
            "customColor": "#2563eb",
            "opacity": 0.96,
            "alwaysOnTop": true,
            "window": {"width": 420, "height": 560},
            "lastFocusedAt": 0
        });
        if !tags.is_empty() {
            note_payload["tags"] = json!(tags);
        }
        let created = notes::operation(
            app,
            json!({"id": id, "op": "create", "source": "agent", "client":client, "note": note_payload}),
        )?;
        if placement == "desktop" {
            let _ = app.emit("agent-open-note", json!({"id": id}));
        }
        return Ok(created);
    }
    let id = args["id"].as_str().ok_or("Missing note id")?;
    let note = file["notes"]
        .get(id)
        .filter(|n| allowed(n))
        .ok_or("NOT_FOUND_OR_OUT_OF_SCOPE")?
        .clone();
    if name == "read_note" {
        return Ok(note);
    }
    if settings["write"] != true {
        return Err("READ_ONLY: 未启用写入权限".into());
    }
    if name == "open_note" {
        if note["lifecycle"] != "active" {
            return Err("请先恢复便签".into());
        }
        app.emit("agent-open-note", json!({"id":id}))
            .map_err(|e| e.to_string())?;
        return Ok(json!({"id":id,"requested":true}));
    }
    let op = match name {
        "update_note" | "append_note" | "replace_in_note" => "save",
        "toggle_task" => "toggleTask",
        "update_note_meta" => "appearance",
        "archive_note" => "archive",
        "trash_note" => "trash",
        "restore_note" => "restore",
        "set_reminder" | "cancel_reminder" => "reminder",
        _ => return Err("Unknown tool".into()),
    };
    let mut mutation =
        json!({"id":id,"op":op,"source":"agent","client":client,"access":settings,"expectedRevision":args["expectedRevision"]});
    if op == "toggleTask" { mutation["task"] = query::task(args)?; }
    if op == "appearance" { mutation["patch"] = query::meta(args, notes::now())?; }
    if op == "save" {
        mutation["patch"] = query::save_patch(name, &note, args)?;
        if name != "append_note" {
            if app.state::<notes::Drafts>().0.lock().map_err(|_| "Cannot lock drafts")?.contains_key(id) { return Err("EDITOR_BUSY: 有未保存草稿".into()); }
            let result = live.enqueue(mutation)?;
            let _ = app.emit("integration-pending", ());
            return Ok(result);
        }
    }
    if op == "reminder" {
        mutation["at"] = if name == "cancel_reminder" {
            Value::Null
        } else {
            args["at"].clone()
        };
    }
    drop(guard);
    notes::operation(app, mutation)
}

#[tauri::command]
pub fn integration_status(app: AppHandle) -> Result<Value, String> {
    let state = app.state::<Integration>();
    let live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    let mut settings = config(&app)?;
    settings["connectionFile"] = json!(data_file(&app, "mcp-connection.json")?.to_string_lossy());
    settings["lastConnectedAt"] = json!(live.last_connected_at);
    settings["lastClient"] = json!(live.last_client);
    settings["listening"] = json!(true);
    Ok(settings)
}

#[tauri::command]
pub fn integration_pending(app: AppHandle) -> Result<Value, String> {
    let state = app.state::<Integration>();
    let live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    Ok(Value::Array(live.pending.iter().map(|p| json!({
        "reviewId":p["reviewId"],"id":p["id"],"client":p["client"],"expectedRevision":p["expectedRevision"]
    })).collect()))
}

#[tauri::command]
pub fn integration_proposal(app: AppHandle, review_id: String) -> Result<Value, String> {
    let state = app.state::<Integration>();
    let live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    let p = &live.pending[live.index(&review_id)?];
    let lock = app.state::<NotesFileLock>();
    let _guard = lock.0.lock().map_err(|_| "Cannot lock notes")?;
    let file = notes::load(&app)?;
    let current = file["notes"].get(p["id"].as_str().ok_or("Missing note id")?).map(|n| {
        let mut snapshot = json!({"title":n["title"],"revision":n["revision"]});
        if p["patch"].get("content").is_some() { snapshot["content"] = n["content"].clone(); }
        snapshot
    });
    Ok(json!({"reviewId":review_id,"patch":p["patch"],"current":current}))
}

/// What the "connect an agent" panel needs: where the adapter and Node live, and which
/// clients are present. Async so the one-time shell lookup never blocks the UI thread.
#[tauri::command]
pub async fn integration_setup(app: AppHandle) -> Result<Value, String> {
    let mut settings = json!({});
    settings["connectionFile"] = json!(data_file(&app, "mcp-connection.json")?.to_string_lossy());
    let script = script_file(&app);
    settings["scriptFile"] = json!(script.as_ref().map(|p| p.to_string_lossy().to_string()));
    // A quarantined app launched from Downloads or a disk image runs from a random,
    // read-only copy whose path disappears; a config pointing there breaks later.
    settings["translocated"] = json!(script
        .as_ref()
        .is_some_and(|p| p.to_string_lossy().contains("/AppTranslocation/")));
    settings["nodePath"] = json!(node_path());
    settings["clients"] = clients(&app);
    Ok(settings)
}

/// The stdio adapter shipped inside the app bundle (falls back to the repo copy in dev).
fn script_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    let bundled = app
        .path()
        .resolve("mcp/pinnote-mcp.mjs", tauri::path::BaseDirectory::Resource)
        .ok()
        .filter(|p| p.is_file());
    #[cfg(debug_assertions)]
    let bundled = bundled.or_else(|| {
        Some(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/pinnote-mcp.mjs"))
            .filter(|p| p.is_file())
            .and_then(|p| p.canonicalize().ok())
    });
    bundled
}

/// Absolute Node.js path, so clients started from the Dock (with a bare PATH) still find it.
/// Looked up once; falls back to plain `node`.
fn node_path() -> String {
    static NODE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NODE.get_or_init(|| {
        #[cfg(unix)]
        {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            let found = std::process::Command::new(shell)
                .args(["-lc", "command -v node"])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .and_then(|out| String::from_utf8(out.stdout).ok())
                .and_then(|out| out.lines().last().map(|l| l.trim().to_string()))
                .filter(|p| p.starts_with('/') && std::path::Path::new(p).is_file());
            if let Some(path) = found {
                return path;
            }
            for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
                if std::path::Path::new(candidate).is_file() {
                    return candidate.into();
                }
            }
        }
        "node".into()
    })
    .clone()
}

/// Which agent clients look installed (their home folder exists) and which already
/// mention the adapter in a user-level config file.
fn clients(app: &AppHandle) -> Value {
    let Ok(home) = app.path().home_dir() else { return json!([]) };
    let pi_dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| home.join(".pi/agent"));
    let list: [(&str, Vec<std::path::PathBuf>, Vec<std::path::PathBuf>); 6] = [
        ("claude", vec![home.join(".claude"), home.join(".claude.json")], vec![home.join(".claude.json")]),
        ("codex", vec![home.join(".codex")], vec![home.join(".codex/config.toml")]),
        (
            "opencode",
            vec![home.join(".config/opencode"), home.join(".opencode")],
            vec![home.join(".config/opencode/opencode.json"), home.join(".config/opencode/opencode.jsonc")],
        ),
        (
            "antigravity",
            vec![home.join(".gemini/antigravity"), home.join(".gemini/config")],
            vec![home.join(".gemini/config/mcp_config.json"), home.join(".gemini/antigravity/mcp_config.json")],
        ),
        ("workbuddy", vec![home.join(".workbuddy")], vec![home.join(".workbuddy/mcp.json")]),
        ("pi", vec![pi_dir.clone()], vec![pi_dir.join("mcp.json")]),
    ];
    json!(list
        .iter()
        .map(|(id, homes, configs)| {
            let configured = configs.iter().any(|file| {
                std::fs::read_to_string(file).is_ok_and(|text| text.contains("pinnote-mcp"))
            });
            json!({"id": id, "installed": configured || homes.iter().any(|p| p.exists()), "configured": configured})
        })
        .collect::<Vec<_>>())
}

#[tauri::command]
pub fn integration_configure(
    app: AppHandle,
    enabled: bool,
    write: bool,
    scope: String,
    note_ids: Option<Vec<String>>,
    tags: Option<Vec<String>>,
) -> Result<(), String> {
    if !matches!(scope.as_str(), "active" | "all" | "selected") {
        return Err("Invalid scope".into());
    }
    let state = app.state::<Integration>();
    let mut live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    atomic_write(
        data_file(&app, "integration.json")?,
        json!({"enabled":enabled,"write":enabled && write,"scope":scope,"noteIds":note_ids.unwrap_or_default(),"tags":tags.unwrap_or_default()}).to_string(),
    )?;
    live.pending.clear();
    let _ = app.emit("integration-pending", ());
    Ok(())
}

#[tauri::command]
pub fn integration_review(app: AppHandle, review_id: String, accept: bool) -> Result<(), String> {
    let state = app.state::<Integration>();
    let mut live = state.0.lock().map_err(|_| "Cannot lock integration")?;
    live.review(&review_id, accept, |mut mutation| {
        let settings = config(&app)?;
        if settings["enabled"] != true || settings["write"] != true { return Err("READ_ONLY".into()); }
        // Re-check the current scope, draft and revision inside the notes transaction.
        mutation["access"] = settings;
        notes::operation(&app, mutation).map(|_| ())
    })?;
    let _ = app.emit("integration-pending", ());
    Ok(())
}

pub fn start(app: AppHandle) -> Result<(), String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let token = uuid::Uuid::new_v4().to_string();
    let path = data_file(&app, "mcp-connection.json")?;
    atomic_write(
        path.clone(),
        json!({"port":listener.local_addr().map_err(|e|e.to_string())?.port(),"token":token})
            .to_string(),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    app.manage(Integration(Mutex::new(Live::default())));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(5)));
            let result = (|| {
                use std::io::Read;
                let mut line = String::new();
                BufReader::new((&stream).take(2_000_001))
                    .read_line(&mut line)
                    .map_err(|e| e.to_string())?;
                if line.len() > 2_000_000 {
                    return Err("Request too large".into());
                }
                let request: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
                if request["token"] != token {
                    return Err("UNAUTHORIZED".into());
                }
                let state = app.state::<Integration>();
                let mut live = state.0.lock().map_err(|_| "Cannot lock integration")?;
                live.last_connected_at = Some(notes::now());
                live.last_client = request["client"].as_str().unwrap_or("").trim().chars().filter(|c| !c.is_control()).take(80).collect();
                let _ = app.emit_to("main", "integration-connected", json!({
                    "lastClient":live.last_client,"lastConnectedAt":live.last_connected_at
                }));
                tool(&app, &request, &config(&app)?, &mut live)
            })();
            let reply = match result {
                Ok(value) => json!({"result":value}),
                Err(error) => json!({"error":error}),
            };
            let _ = writeln!(stream, "{reply}");
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_is_bounded_by_count_and_preserves_conflicted_items() {
        let mut live = Live::default();
        let item = json!({"id":"a","patch":{"content":"正文"},"access":{"scope":"all"}});
        let first = live.enqueue(item.clone()).unwrap();
        assert_eq!(first["pending"], true);
        let id = first["reviewId"].as_str().unwrap();
        for _ in 1..16 {
            assert_ne!(live.enqueue(item.clone()).unwrap()["reviewId"], id);
        }
        assert!(live.enqueue(item.clone()).unwrap_err().starts_with("REVIEW_QUEUE_FULL"));
        for reason in ["READ_ONLY", "VERSION_CONFLICT", "EDITOR_BUSY", "NOT_FOUND_OR_OUT_OF_SCOPE"] {
            assert_eq!(live.review(id, true, |_| Err(reason.into())).unwrap_err(), reason);
            assert_eq!(live.pending.len(), 16);
            assert_eq!(live.pending[0]["patch"], item["patch"]);
        }
        live.review(id, false, |_| panic!("reject cannot apply")).unwrap();
        assert!(live.index(id).is_err());
        let next = live.enqueue(item.clone()).unwrap();
        live.review(next["reviewId"].as_str().unwrap(), true, |p| {
            assert!(p.get("access").is_none());
            assert_eq!(p["patch"], item["patch"]);
            Ok(())
        }).unwrap();
        assert_eq!(live.pending.len(), 15);
    }

    #[test]
    fn review_capacity_counts_title_and_content_as_utf8_bytes() {
        let mut live = Live::default();
        let big = json!({"patch":{"content":"📝".repeat(1024 * 1024 - 1)}});
        live.enqueue(big).unwrap();
        let last = live.enqueue(json!({"patch":{"title":"汉","content":"a"}})).unwrap();
        assert!(live.enqueue(json!({"patch":{"title":"!"}})).unwrap_err().starts_with("REVIEW_QUEUE_FULL"));
        assert_eq!(live.pending.len(), 2);
        live.review(last["reviewId"].as_str().unwrap(), false, |_| unreachable!()).unwrap();
        live.enqueue(json!({"patch":{"title":"abcd"}})).unwrap();
    }
}
