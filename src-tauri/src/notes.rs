//! Shared persistence and conflict checks for UI and local integrations.
use crate::{atomic_write, data_file, read_optional, NotesFileLock};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
#[derive(Default)]
pub struct Drafts(pub Mutex<HashMap<String, String>>);
#[tauri::command]
pub fn note_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    id: String,
    dirty: bool,
) -> Result<(), String> {
    crate::perf::count("ipc.note_draft", None);
    let state = app.state::<Drafts>();
    let mut drafts = state.0.lock().map_err(|_| "Cannot lock drafts")?;
    if dirty {
        drafts.insert(id, window.label().into());
    } else if drafts.get(&id).is_some_and(|label| label == window.label()) {
        drafts.remove(&id);
    }
    Ok(())
}

/// Read the durable body and revision together, after this window's queued saves.
#[tauri::command]
pub fn saved_note_for_copy(app: AppHandle, id: String) -> Result<Value, String> {
    let lock = app.state::<NotesFileLock>();
    let _guard = lock.0.lock().map_err(|_| "Cannot lock notes")?;
    let drafts = app.state::<Drafts>();
    if drafts.0.lock().map_err(|_| "Cannot lock drafts")?.contains_key(&id) {
        return Err("EDITOR_BUSY: 便签有未保存的草稿，请先保存再复制".into());
    }
    load(&app)?["notes"].get(&id).cloned().ok_or_else(|| "便签已不存在".into())
}

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn normalize(file: &mut Value) -> Result<(), String> {
    if file["version"].as_u64().is_some_and(|v| v > 2) {
        return Err("便签来自更新版本，请升级应用；原数据已保留".into());
    }
    let notes = file
        .get_mut("notes")
        .and_then(Value::as_object_mut)
        .ok_or("便签数据格式无效，原文件已保留")?;
    for (id, note) in notes {
        if !note.is_object() || !note["title"].is_string() || !note["content"].is_string() {
            return Err("便签数据格式无效，原文件已保留".into());
        }
        note["id"] = json!(id);
        if note.get("revision").is_none() || note["revision"] == 0 {
            note["revision"] = json!(1);
        }
        if note.get("lifecycle").is_none() {
            note["lifecycle"] = json!("active");
        }
        if note.get("placement").is_none() {
            note["placement"] = json!("desktop");
        }
        if !matches!(
            note["lifecycle"].as_str(),
            Some("active" | "archived" | "trash")
        ) || !matches!(note["placement"].as_str(), Some("center" | "desktop"))
            || note["revision"].as_u64().is_none()
        {
            return Err("便签状态格式无效，原文件已保留".into());
        }
        if note["lifecycle"] != "active" {
            note["placement"] = json!("center");
        }
    }
    file["version"] = json!(2);
    if !file["history"].is_array() {
        file["history"] = json!([]);
    }
    if !file["tombstones"].is_array() {
        file["tombstones"] = json!([]);
    }
    Ok(())
}

/// The parsed notes file, valid while the file on disk keeps the same mtime and size.
/// Every write in this process goes through `store`, so the app reads and parses the
/// library once instead of on every operation; an outside change is still picked up.
struct Cached {
    path: std::path::PathBuf,
    stamp: (std::time::SystemTime, u64),
    file: Value,
}
static CACHE: std::sync::Mutex<Option<Cached>> = std::sync::Mutex::new(None);

fn stamp(path: &std::path::Path) -> Option<(std::time::SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn remember(path: &std::path::Path, file: Value) {
    if let (Some(stamp), Ok(mut cache)) = (stamp(path), CACHE.lock()) {
        *cache = Some(Cached {
            path: path.to_path_buf(),
            stamp,
            file,
        });
    }
}

/// Drop the parsed copy, e.g. after a backup replaced the file.
pub fn forget() {
    if let Ok(mut cache) = CACHE.lock() {
        *cache = None;
    }
}

const GENERATION: &str = "_geometryGeneration";
const WINDOWS: &str = "notes-windows.json";

// A checkpoint contains all windows. Its new generation invalidates the previous
// overlay in the same atomic rename, including after a crash before cleanup.
fn checkpoint(path: &std::path::Path, file: &mut Value) -> Result<(), String> {
    file[GENERATION] = json!(uuid::Uuid::new_v4().to_string());
    atomic_write(path.to_owned(), file.to_string())?;
    let _ = std::fs::remove_file(path.with_file_name(WINDOWS));
    Ok(())
}

fn windows(path: &std::path::Path, file: &Value) -> Result<Value, String> {
    if file[GENERATION].is_string() {
        if let Some(raw) = read_optional(path.with_file_name(WINDOWS))? {
            let overlay: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            if overlay["generation"] == file[GENERATION] {
                if !overlay["windows"].as_object().is_some_and(|m| m.values().all(Value::is_object)) {
                    return Err("Invalid window storage".into());
                }
                return Ok(overlay);
            }
        }
    }
    Ok(json!({"generation":file[GENERATION], "windows":{}}))
}

fn persist_window(path: &std::path::Path, file: &mut Value, id: &str) -> Result<(), String> {
    if !file[GENERATION].is_string() { return checkpoint(path, file); }
    let mut overlay = windows(path, file)?;
    overlay["windows"][id] = file["notes"][id]["window"].clone();
    atomic_write(path.with_file_name(WINDOWS), overlay.to_string())
}

fn merge_windows(path: &std::path::Path, file: &mut Value) -> Result<(), String> {
    let overlay = windows(path, file)?;
    for (id, window) in overlay["windows"].as_object().unwrap() {
        if let Some(note) = file["notes"].get_mut(id) { note["window"] = window.clone(); }
    }
    Ok(())
}

/// Caller holds NotesFileLock. The resulting v2 file can be restored on its own.
pub fn snapshot_bytes(dir: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
    let path = dir.join("notes.json");
    let Some(raw) = read_optional(path.clone())? else { return Ok(None) };
    let mut file: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if file.get(GENERATION).is_none() { return Ok(Some(raw.into_bytes())); }
    merge_windows(&path, &mut file)?;
    file.as_object_mut().unwrap().remove(GENERATION);
    Ok(Some(file.to_string().into_bytes()))
}

pub fn store(app: &AppHandle, file: &Value) -> Result<(), String> {
    let path = data_file(app, "notes.json")?;
    let mut file = file.clone();
    checkpoint(&path, &mut file)?;
    remember(&path, file);
    Ok(())
}

pub fn load(app: &AppHandle) -> Result<Value, String> {
    let path = data_file(app, "notes.json")?;
    let file = take_file(&path)?;
    remember(&path, file.clone());
    Ok(file)
}

// Move the parsed library into the transaction. A failed write drops the dirty
// value, so the next reader reloads the last durable checkpoint and overlay.
fn take_file(path: &std::path::Path) -> Result<Value, String> {
    let started = std::time::Instant::now();
    if let (Some(current), Ok(mut cache)) = (stamp(path), CACHE.lock()) {
        if let Some(cached) = cache.take().filter(|c| c.path == path && c.stamp == current) {
            crate::perf::count("disk.cache_hit", Some(started));
            return Ok(cached.file);
        }
    }
    let raw = read_optional(path.to_owned())?;
    let mut file: Value = match &raw {
        Some(raw) => {
            serde_json::from_str(raw).map_err(|e| format!("Cannot parse notes file: {e}"))?
        }
        None => json!({"version":2,"notes":{},"lastActiveNoteId":"","lastClosedNoteId":""}),
    };
    let migrate = file["version"] != 2;
    normalize(&mut file)?;
    crate::perf::count("disk.read_parse", Some(started));
    if migrate {
        let mut backup = path.with_file_name("notes.before-v2.json");
        if backup.exists()
            && std::fs::read_to_string(&backup).map_err(|e| format!("无法读取迁移备份：{e}"))?
                != *raw.as_ref().unwrap()
        {
            backup = path.with_file_name(format!("notes.before-v2-{}.json", uuid::Uuid::new_v4()));
        }
        if !backup.exists() {
            let mut target =
                std::fs::File::create_new(&backup).map_err(|e| format!("备份失败：{e}"))?;
            use std::io::Write;
            let result = target
                .write_all(raw.as_ref().unwrap().as_bytes())
                .and_then(|_| target.sync_all())
                .map_err(|e| format!("备份失败：{e}"));
            if let Err(error) = result {
                drop(target);
                let _ = std::fs::remove_file(&backup);
                return Err(error);
            }
        }
        atomic_write(path.to_owned(), file.to_string())?;
    }
    merge_windows(path, &mut file)?;
    Ok(file)
}

/// Tags: trimmed, at most 20 characters, no '#', no duplicates, at most 12 per note.
// An expanded desktop note owns its editor. Capsules and edge tabs edit in the center.
pub fn owns_editor(note: &Value, id: &str, owner: &str) -> bool {
    note["lifecycle"] == "active" && if note["placement"] == "desktop" && note["window"]["collapsed"] != true {
        owner.strip_prefix("note-") == Some(id)
    } else { owner == "main" }
}

pub fn clean_tags(tags: &Value) -> Result<Vec<String>, String> {
    let list = tags.as_array().ok_or("Invalid tags")?;
    let mut out: Vec<String> = Vec::new();
    for tag in list {
        let text = tag.as_str().ok_or("Invalid tags")?.trim().trim_start_matches('#').trim();
        if text.is_empty() {
            continue;
        }
        if text.chars().count() > 20 || text.chars().any(char::is_control) {
            return Err("标签最多 20 个字".into());
        }
        if !out.iter().any(|t| t.to_lowercase() == text.to_lowercase()) {
            out.push(text.to_string());
        }
    }
    if out.len() > 12 {
        return Err("每张便签最多 12 个标签".into());
    }
    Ok(out)
}

pub fn validate_colors(patch: &Value) -> Result<(), String> {
    if let Some(theme) = patch.get("theme") {
        if !matches!(
            theme.as_str(),
            Some("paper" | "cream" | "mint" | "rose" | "sky" | "grape" | "ink" | "custom")
        ) {
            return Err("Invalid theme".into());
        }
    }
    if let Some(color) = patch.get("customColor") {
        let text = color.as_str().ok_or("Invalid color")?;
        if text.len() != 7
            || !text.starts_with('#')
            || !text[1..].chars().all(|c| c.is_ascii_hexdigit())
        {
            return Err("Invalid color".into());
        }
    }
    Ok(())
}

fn toggle_mark(note: &mut Value, target: &Value, restore: Option<&str>) -> Result<(), String> {
    if note["lifecycle"] != "active" {
        return Err("便签已移出普通列表，请先恢复".into());
    }
    let content = note["content"].as_str().ok_or("Invalid content")?;
    // Undo only if this row still has the state produced by the original toggle.
    let expected = target["checked"].as_bool().map(|checked| if restore.is_some() { !checked } else { checked });
    let item = crate::journal::checklist_items(content)
        .find(|item| Some(item.line as u64) == target["lineIndex"].as_u64())
        .filter(|item| Some(item.text) == target["text"].as_str()
            && Some(item.checked) == expected)
        .ok_or("TASK_CHANGED: 待办已更新")?;
    let mut content = content.to_owned();
    content.replace_range(item.mark_offset..item.mark_offset + 1,
        restore.unwrap_or(if item.checked { " " } else { "x" }));
    note["content"] = json!(content);
    note["editedAt"] = json!(now());
    Ok(())
}

pub fn mutate(file: &mut Value, request: &Value) -> Result<Value, String> {
    let op = request["op"].as_str().ok_or("Missing operation")?;
    let id = request["id"].as_str().ok_or("Missing note id")?;
    if id.is_empty() || id.len() > 150 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("Invalid note id".into());
    }
    let existing = file["notes"].get(id).cloned();
    if op == "create" {
        if existing.is_some()
            || file["tombstones"]
                .as_array()
                .is_some_and(|ids| ids.contains(&json!(id)))
        {
            return Err("Note id already used".into());
        }
        let mut note = request["note"].clone();
        if !note.is_object() || !note["title"].is_string() || !note["content"].is_string() {
            return Err("Invalid note".into());
        }
        note["id"] = json!(id);
        note["revision"] = json!(1);
        note["lifecycle"] = json!("active");
        note["placement"] = json!(if note["placement"] == "desktop" {
            "desktop"
        } else {
            "center"
        });
        note["createdAt"] = json!(now());
        note["updatedAt"] = json!(now());
        note["editedAt"] = json!(now());
        file["notes"][id] = note.clone();
        if request["source"] == "agent" {
            let history = file["history"].as_array_mut().unwrap();
            let at = history
                .last()
                .and_then(|h| h["at"].as_u64())
                .unwrap_or(0)
                .saturating_add(1)
                .max(now());
            history.push(json!({"at":at,"op":"create","source":"agent","client":request["client"],"note":note}));
            if history.len() > 100 {
                history.remove(0);
            }
        }
        return Ok(note);
    }
    let before = existing.ok_or("NOT_FOUND: 便签已永久删除")?;
    if request.get("access").is_some_and(|access| !crate::integration::in_scope(access, &before)) {
        return Err("NOT_FOUND_OR_OUT_OF_SCOPE".into());
    }
    if op == "focus" {
        if before["lifecycle"] == "active" {
            file["notes"][id]["lastFocusedAt"] = json!(now());
            file["lastActiveNoteId"] = json!(id);
        }
        return Ok(file["notes"][id].clone());
    }
    if op == "appearance" {
        if before["lifecycle"] != "active" {
            return Err("请先恢复便签".into());
        }
        let mut note = before.clone();
        let patch = &request["patch"];
        // Tag-only edits normally commute with body saves. AI proposals also depend on the
        // exact body, owner and tag list that were previewed.
        if let Some(expected) = request.get("expectedTags") {
            if request["expectedRevision"] != before["revision"]
                || expected != &before["tags"]
                || !owns_editor(&before, id, request["owner"].as_str().unwrap_or(""))
            {
                return Err("VERSION_CONFLICT: 便签或标签已更改".into());
            }
        }
        validate_colors(patch)?;
        for key in ["theme", "customColor"] {
            if let Some(value) = patch.get(key) { note[key] = value.clone(); }
        }
        if let Some(opacity) = patch.get("opacity") {
            if !opacity.as_f64().is_some_and(|v| (0.0..=1.0).contains(&v)) {
                return Err("Invalid opacity".into());
            }
            note["opacity"] = opacity.clone();
        }
        if let Some(pin) = patch.get("alwaysOnTop") {
            if !pin.is_boolean() {
                return Err("Invalid pin state".into());
            }
            note["alwaysOnTop"] = pin.clone();
        }
        // Starring (kept at the top of the list) and tags are list metadata, like colour.
        if let Some(starred) = patch.get("starredAt") {
            if !(starred.is_null() || starred.as_u64().is_some()) {
                return Err("Invalid star".into());
            }
            note["starredAt"] = starred.clone();
        }
        if let Some(tags) = patch.get("tags") {
            note["tags"] = json!(clean_tags(tags)?);
        }
        // Independent presentation metadata must not invalidate an unsaved body.
        file["notes"][id] = note.clone();
        return Ok(note);
    }
    if op != "window" && request["expectedRevision"].as_u64() != before["revision"].as_u64() {
        return Err(format!(
            "VERSION_CONFLICT: 便签已更改（版本 {}），草稿保留，请重新读取或导出",
            before["revision"]
        ));
    }
    if op == "purge" {
        if before["lifecycle"] != "trash" {
            return Err("只能在回收站永久删除".into());
        }
        remove(file, id);
        return Ok(Value::Null);
    }
    let mut note = before.clone();
    let mut task_undo = false;
    match op {
        "window" => {
            if before["lifecycle"] != "active" {
                return Err("请先恢复便签".into());
            }
            let window = request["patch"]["window"].clone();
            if !window.is_object() {
                return Err("Invalid window".into());
            }
            note["window"] = window;
            // Geometry is last-writer-wins presentation state, like appearance: it must
            // neither conflict with nor invalidate a body draft being edited elsewhere.
            file["notes"][id] = note.clone();
            return Ok(note);
        }
        "toggleTask" => {
            if request["source"] == "agent" {
                if request["access"]["enabled"] != true || request["access"]["write"] != true {
                    return Err("READ_ONLY".into());
                }
            } else if !matches!(request["owner"].as_str(), Some("main" | "preview-shared")) {
                return Err("只能从待办汇总或便签预览勾选".into());
            }
            toggle_mark(&mut note, &request["task"], None)?;
        }
        "save" => {
            if before["lifecycle"] != "active" {
                return Err("便签不在普通列表，草稿未覆盖".into());
            }
            if let Some(owner) = request["owner"].as_str() {
                if (request["patch"].get("content").is_some()
                    || request["patch"].get("title").is_some())
                    && !owns_editor(&before, id, owner)
                {
                    return Err("EDITOR_MOVED: 编辑位置已改变，草稿未覆盖".into());
                }
            }
            for field in ["title", "content", "window"] {
                if let Some(value) = request["patch"].get(field) {
                    note[field] = value.clone();
                }
            }
            if !note["title"].is_string() || !note["content"].is_string() {
                return Err("Invalid content".into());
            }
            // The list shows when the words last changed; window, colour, reminder and
            // lifecycle changes leave it alone.
            if note["title"] != before["title"] || note["content"] != before["content"] {
                note["editedAt"] = json!(now());
            }
        }
        "revert" => {
            // Restore an earlier title and body (looked up by `operation`); the version
            // being replaced is kept, so the restore itself can be undone.
            if before["lifecycle"] != "active" {
                return Err("请先恢复便签".into());
            }
            let version = &request["version"];
            if !version["title"].is_string() || !version["content"].is_string() {
                return Err("恢复版本不存在".into());
            }
            note["title"] = version["title"].clone();
            note["content"] = version["content"].clone();
            note["editedAt"] = json!(now());
        }
        "archive" | "trash" => {
            note["lifecycle"] = json!(if op == "archive" { "archived" } else { "trash" });
            note["placement"] = json!("center");
            note["window"]["edge"] = Value::Null;
            if op == "archive" && note["reminder"].is_object() {
                note["reminder"]["state"] = json!("paused");
            } else {
                note["reminder"] = Value::Null;
            }
        }
        "restore" => {
            note["lifecycle"] = json!("active");
            note["placement"] = json!("center");
            note["reminder"] = Value::Null;
        }
        "reminder" => {
            if before["lifecycle"] != "active" {
                return Err("请先恢复便签".into());
            }
            if request["at"].is_null() {
                note["reminder"] = Value::Null;
            } else {
                let at = request["at"]
                    .as_u64()
                    .filter(|at| *at > now())
                    .ok_or("请选择未来的提醒时间")?;
                note["reminder"] = json!({"at":at,"state":"pending"});
            }
        }
        "desktop" | "center" => {
            if before["lifecycle"] != "active" {
                return Err("请先恢复便签".into());
            }
            note["placement"] = json!(op);
            if op == "center" {
                note["window"]["edge"] = Value::Null;
            }
        }
        "undo" => {
            let index = request["historyId"].as_u64().ok_or("Missing history id")?;
            let old = file["history"]
                .as_array()
                .unwrap()
                .iter()
                .find(|h| h["at"].as_u64() == Some(index) && h["note"]["id"] == id)
                .ok_or("恢复版本不存在")?;
            if old["op"] == "toggleTask" {
                let body = old["note"]["content"].as_str().ok_or("Invalid content")?;
                let item = crate::journal::checklist_items(body)
                    .find(|item| Some(item.line as u64) == old["task"]["lineIndex"].as_u64())
                    .ok_or("TASK_CHANGED: 原待办不存在")?;
                toggle_mark(&mut note, &old["task"], Some(&body[item.mark_offset..item.mark_offset+1]))?;
                task_undo = true;
            } else {
                note = old["note"].clone();
                if old["op"] == "create" {
                    note["lifecycle"] = json!("trash");
                }
                note["placement"] = json!("center");
                note["reminder"] = Value::Null;
                note["window"]["edge"] = Value::Null;
            }
        }
        _ => return Err(format!("Unknown operation: {op}")),
    }
    if !task_undo && (matches!(op, "archive" | "trash" | "undo") || request["source"] == "agent") {
        let history = file["history"].as_array_mut().unwrap();
        let at = history
            .last()
            .and_then(|h| h["at"].as_u64())
            .unwrap_or(0)
            .saturating_add(1)
            .max(now());
        let mut entry = json!({"at":at,"op":op,"source":request["source"],"client":request["client"],"note":before});
        if op == "toggleTask" { entry["task"] = request["task"].clone(); }
        history.push(entry);
        if history.len() > 100 {
            history.remove(0);
        }
    }
    // When a note entered the trash, for emptying it after the chosen number of days.
    if note["lifecycle"] == "trash" {
        if before["lifecycle"] != "trash" || !note["trashedAt"].is_u64() {
            note["trashedAt"] = json!(now());
        }
    } else if let Some(fields) = note.as_object_mut() {
        fields.remove("trashedAt");
    }
    note["revision"] = json!(before["revision"].as_u64().unwrap_or(0) + 1);
    note["updatedAt"] = json!(now());
    file["notes"][id] = note.clone();
    Ok(note)
}

/// Delete a note for good, with its undo history; the tombstone keeps it from coming back.
fn remove(file: &mut Value, id: &str) {
    file["notes"].as_object_mut().unwrap().remove(id);
    file["tombstones"].as_array_mut().unwrap().push(json!(id));
    file["history"]
        .as_array_mut()
        .unwrap()
        .retain(|h| h["note"]["id"] != id);
}

const DAY: u64 = 24 * 3600 * 1000;

/// Empty trash older than `days` (0 keeps it forever). Notes trashed before `trashedAt`
/// existed are stamped now instead, so an upgrade never deletes anything straight away.
/// Returns whether the file changed and which notes were deleted.
pub fn sweep_trash(file: &mut Value, now: u64, days: u64) -> (bool, Vec<String>) {
    let mut stamped = false;
    let mut expired = Vec::new();
    for (id, note) in file["notes"].as_object_mut().unwrap() {
        if note["lifecycle"] != "trash" {
            continue;
        }
        match note["trashedAt"].as_u64() {
            None => {
                note["trashedAt"] = json!(now);
                stamped = true;
            }
            Some(at) if days > 0 && now.saturating_sub(at) >= days * DAY => expired.push(id.clone()),
            Some(_) => {}
        }
    }
    for id in &expired {
        remove(file, id);
    }
    (stamped || !expired.is_empty(), expired)
}

/// The trash setting from settings.json; 30 days when unset or unreadable.
fn trash_days(app: &AppHandle) -> u64 {
    data_file(app, "settings.json")
        .ok()
        .and_then(|path| read_optional(path).ok().flatten())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|settings| settings["trashDays"].as_u64())
        .filter(|days| matches!(days, 0 | 30 | 60 | 90))
        .unwrap_or(30)
}

fn sweep_expired_in(dir: &std::path::Path, at: u64, days: u64) -> Result<Vec<String>, String> {
    let path = dir.join("notes.json");
    let mut file = take_file(&path)?;
    let (changed, expired) = sweep_trash(&mut file, at, days);
    if !expired.is_empty() {
        // The durable library still contains every expired note until checkpoint.
        crate::backup::snapshot_before_purge(dir)?;
    }
    if changed {
        checkpoint(&path, &mut file)?;
    }
    remember(&path, file);
    Ok(expired)
}

/// Run by the background loop: delete expired trash and tell every window.
pub fn empty_expired_trash(app: &AppHandle) -> Result<(), String> {
    let days = trash_days(app);
    let state = app.state::<NotesFileLock>();
    let _guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    let expired = sweep_expired_in(&crate::data_dir(app)?, now(), days)?;
    for id in expired {
        let request = json!({"id":id,"op":"purge","source":"system"});
        crate::journal::after_change(app, &request, None, &Value::Null);
        let _ = app.emit(
            "notes-changed",
            json!({"id":id,"note":Value::Null,"op":"purge","layout":false,"source":"system","by":Value::Null}),
        );
    }
    Ok(())
}

fn check_draft(request: &Value, state: &Drafts) -> Result<(), String> {
    let agent = request["source"] == "agent";
    if agent && request["op"] == "appearance" {
        return crate::integration_tools::validate_meta(&request["patch"]);
    }
    let protected = matches!(request["op"].as_str(),
        Some("toggleTask" | "archive" | "trash" | "restore" | "undo" | "revert" | "center" | "desktop"));
    if agent || (request["source"] == "ui" && protected) {
        let drafts = state.0.lock().map_err(|_| "Cannot lock drafts")?;
        if let Some(owner) = drafts.get(request["id"].as_str().unwrap_or("")) {
            return Err(if agent {
                "EDITOR_BUSY: 用户有未保存草稿，请稍后重新读取版本再试".into()
            } else {
                format!("EDITOR_BUSY: {owner} 有未保存草稿，请保存后重试")
            });
        }
    }
    Ok(())
}

pub fn operation(app: &AppHandle, mut request: Value) -> Result<Value, String> {
    let state = app.state::<NotesFileLock>();
    let wait = std::time::Instant::now();
    let _guard = state.0.lock().map_err(|_| "Cannot lock notes")?;
    crate::perf::count("notes.lock_wait", Some(wait));
    let held = std::time::Instant::now();
    check_draft(&request, &app.state::<Drafts>())?;
    let path = data_file(app, "notes.json")?;
    let mut file = take_file(&path)?;
    let before = file["notes"].get(request["id"].as_str().unwrap_or("")).cloned();
    // Re-focusing the note that is already the most recent one changes nothing a
    // reader relies on within a few seconds: skip the disk write and the broadcast.
    if request["op"] == "focus" {
        if let Some(b) = &before {
            let id = request["id"].as_str().unwrap_or("");
            if file["lastActiveNoteId"] == id
                && b["lifecycle"] == "active"
                && b["lastFocusedAt"]
                    .as_u64()
                    .is_some_and(|at| now().saturating_sub(at) < 10_000)
            {
                remember(&path, file);
                return Ok(before.unwrap());
            }
        }
    }
    if request["op"] == "revert" {
        let at = request["versionAt"].as_u64().ok_or("Missing version")?;
        request["version"] = crate::journal::find_version(app, request["id"].as_str().unwrap_or(""), at)?;
    }
    let note = mutate(&mut file, &request)?;
    let window_only = request["op"] == "window";
    if window_only {
        persist_window(&path, &mut file, request["id"].as_str().unwrap())?;
    } else {
        checkpoint(&path, &mut file)?;
    }
    // Version history and activity counts are best effort: the note itself is saved.
    let journal = std::time::Instant::now();
    crate::journal::after_change(app, &request, before.as_ref(), &note);
    crate::perf::count("notes.journal", Some(journal));
    // Edge queues only need to re-layout when docking-relevant state changed,
    // not on every body save.
    let layout = before.as_ref().is_none_or(|b| {
        ["lifecycle", "placement"].iter().any(|k| b[k] != note[k])
            || ["collapsed", "edge"]
                .iter()
                .any(|k| b["window"][k] != note["window"][k])
    });
    let event = std::time::Instant::now();
    let mut change = json!({"id":request["id"],"op":request["op"],"layout":layout,
                            "source":request["source"],"by":request["owner"]});
    if window_only {
        change["window"] = note["window"].clone();
        change["revision"] = note["revision"].clone();
    } else {
        change["note"] = note.clone();
    }
    let _ = app.emit("notes-changed", change);
    crate::perf::count("notes.event", Some(event));
    if !matches!(request["op"].as_str(), Some("focus" | "window")) {
        crate::refresh_tray_with(app, &file);
    }
    remember(&path, file);
    crate::perf::count("notes.lock_held", Some(held));
    Ok(note)
}

#[tauri::command]
pub fn note_operation(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: Value,
) -> Result<Value, String> {
    crate::perf::count(
        &format!("ipc.op.{}", request["op"].as_str().unwrap_or("?")),
        None,
    );
    let mut request = request;
    request["source"] = json!("ui");
    request["owner"] = json!(window.label());
    operation(&app, request)
}

#[cfg(test)]
mod trash_backup_tests {
    use super::*;
    use std::fs;

    fn library() -> Value {
        json!({"version":2,"notes":{"x":{"title":"保留","content":"可恢复","lifecycle":"trash","trashedAt":1}}})
    }

    #[test]
    fn failed_backup_leaves_expired_trash_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.json");
        let raw = library().to_string();
        fs::write(&path, &raw).unwrap();
        fs::write(dir.path().join("backups"), "occupied").unwrap();
        assert!(sweep_expired_in(dir.path(), 31 * DAY, 30).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), raw);
    }

    #[test]
    fn purge_backs_up_current_trash_and_window_even_with_a_recent_copy() {
        let dir = tempfile::tempdir().unwrap();
        let copies = dir.path().join("backups");
        fs::create_dir(&copies).unwrap();
        let recent = copies.join(format!("notes-{}.json", now()));
        fs::write(&recent, "{}").unwrap();
        let mut file = library();
        file[GENERATION] = json!("g");
        fs::write(dir.path().join("notes.json"), file.to_string()).unwrap();
        fs::write(dir.path().join(WINDOWS), r#"{"generation":"g","windows":{"x":{"width":570}}}"#).unwrap();
        assert_eq!(sweep_expired_in(dir.path(), 31 * DAY, 30).unwrap(), ["x"]);
        let snapshot = fs::read_dir(&copies).unwrap().map(|e| e.unwrap().path())
            .find(|p| p != &recent).expect("current backup");
        let mut saved: Value = serde_json::from_slice(&fs::read(snapshot).unwrap()).unwrap();
        normalize(&mut saved).unwrap();
        assert_eq!(saved["notes"]["x"]["content"], "可恢复");
        assert_eq!(saved["notes"]["x"]["window"]["width"], 570);
        assert!(saved.get(GENERATION).is_none());
        assert!(take_file(&dir.path().join("notes.json")).unwrap()["notes"].get("x").is_none());
    }

    #[test]
    fn purge_reuses_an_identical_backup_and_skips_backup_when_nothing_expires() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let raw = library().to_string();
        fs::write(root.join("notes.json"), &raw).unwrap();
        assert!(sweep_expired_in(root, DAY, 30).unwrap().is_empty());
        let copies = root.join("backups");
        assert!(!copies.exists());
        fs::create_dir(&copies).unwrap();
        fs::write(copies.join("notes-1.json"), &raw).unwrap();
        assert_eq!(sweep_expired_in(root, 31 * DAY, 30).unwrap(), ["x"]);
        assert_eq!(fs::read_dir(copies).unwrap().count(), 1);
    }
}

#[cfg(test)]
mod trash_tests {
    use super::*;

    #[test]
    fn geometry_survives_restart_and_snapshot_restore() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("notes.json");
        let mut file = file_with(json!({"a":{"content":"body","revision":3,"window":{"x":1}},"b":{"content":"other"}}));
        checkpoint(&path, &mut file).unwrap();
        let base = std::fs::read(&path).unwrap();
        file["notes"]["a"]["window"] = json!({"x":2});
        persist_window(&path, &mut file, "a").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), base);
        let bytes = snapshot_bytes(&dir).unwrap().unwrap();
        let saved: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(saved["notes"], file["notes"]);
        assert!(saved.get(GENERATION).is_none());
        file["notes"]["a"]["window"] = json!({"x":3});
        persist_window(&path, &mut file, "a").unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(snapshot_bytes(&dir).unwrap().unwrap(), bytes);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn file_with(notes: Value) -> Value {
        json!({"version":2,"notes":notes,"history":[{"at":1,"op":"trash","note":{"id":"old"}}],"tombstones":[]})
    }

    #[test]
    fn trashing_stamps_the_time_and_restoring_clears_it() {
        let mut f = file_with(json!({"a":{"id":"a","title":"","content":"","revision":1,"lifecycle":"active","placement":"center","window":{}}}));
        let note = mutate(&mut f, &json!({"id":"a","op":"trash","expectedRevision":1})).unwrap();
        assert!(note["trashedAt"].is_u64());
        let note = mutate(&mut f, &json!({"id":"a","op":"restore","expectedRevision":2})).unwrap();
        assert!(note.get("trashedAt").is_none());
    }

    #[test]
    fn the_sweep_deletes_only_expired_trash_and_never_unstamped_notes() {
        let now = 100 * DAY;
        let mut f = file_with(json!({
            "old":{"id":"old","lifecycle":"trash","trashedAt":now - 31 * DAY},
            "new":{"id":"new","lifecycle":"trash","trashedAt":now - 29 * DAY},
            "legacy":{"id":"legacy","lifecycle":"trash"},
            "kept":{"id":"kept","lifecycle":"archived","trashedAt":0}
        }));
        let (changed, gone) = sweep_trash(&mut f, now, 30);
        assert!(changed);
        assert_eq!(gone, vec!["old".to_string()]);
        assert_eq!(f["notes"]["legacy"]["trashedAt"], json!(now), "stamped, not deleted");
        assert!(f["notes"].get("kept").is_some() && f["notes"].get("new").is_some());
        assert_eq!(f["tombstones"], json!(["old"]));
        assert_eq!(f["history"], json!([]), "its undo history goes too");
        assert_eq!(sweep_trash(&mut f, now, 30), (false, vec![]));
        assert_eq!(sweep_trash(&mut f, now + 365 * DAY, 0), (false, vec![]), "0 keeps the trash");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn file() -> Value {
        let mut f =
            json!({"version":1,"notes":{"a":{"title":"旧便签","content":"草稿","window":{}}}});
        normalize(&mut f).unwrap();
        f
    }
    #[test]
    fn lifecycle_conflicts_and_tombstones() {
        let mut f = file();
        assert_eq!(f["notes"]["a"]["placement"], "desktop");
        mutate(&mut f, &json!({"id":"a","op":"trash","expectedRevision":1})).unwrap();
        assert!(mutate(
            &mut f,
            &json!({"id":"a","op":"save","expectedRevision":1,"patch":{"content":"stale"}})
        )
        .is_err());
        mutate(
            &mut f,
            &json!({"id":"a","op":"restore","expectedRevision":2}),
        )
        .unwrap();
        assert_eq!(f["notes"]["a"]["placement"], "center");
        assert_eq!(f["notes"]["a"]["content"], "草稿");
        assert!(mutate(&mut f, &json!({"id":"a","op":"purge","expectedRevision":3})).is_err());
        mutate(&mut f, &json!({"id":"a","op":"trash","expectedRevision":3})).unwrap();
        mutate(&mut f, &json!({"id":"a","op":"purge","expectedRevision":4})).unwrap();
        assert!(mutate(
            &mut f,
            &json!({"id":"a","op":"create","note":{"title":"","content":""}})
        )
        .is_err());
    }
    #[test]
    fn edited_at_follows_title_and_body_only() {
        let mut f = file();
        assert!(f["notes"]["a"]["editedAt"].is_null());
        mutate(&mut f,&json!({"id":"a","op":"save","expectedRevision":1,"patch":{"window":{"x":1}}})).unwrap();
        assert!(f["notes"]["a"]["editedAt"].is_null());
        mutate(&mut f,&json!({"id":"a","op":"reminder","expectedRevision":2,"at":null})).unwrap();
        assert!(f["notes"]["a"]["editedAt"].is_null());
        mutate(&mut f,&json!({"id":"a","op":"save","expectedRevision":3,"patch":{"content":"新内容"}})).unwrap();
        assert!(f["notes"]["a"]["editedAt"].as_u64().is_some());
        mutate(&mut f,&json!({"id":"b","op":"create","note":{"title":"新","content":""}})).unwrap();
        assert!(f["notes"]["b"]["editedAt"].as_u64().is_some());
    }
    #[test]
    fn stars_and_tags_are_metadata_that_never_bump_the_revision() {
        let mut f = file();
        mutate(&mut f,&json!({"id":"a","op":"appearance","patch":{"starredAt":5,"tags":[" 工作 ","#读书","工作",""]}})).unwrap();
        assert_eq!(f["notes"]["a"]["revision"], 1);
        assert_eq!(f["notes"]["a"]["starredAt"], 5);
        assert_eq!(f["notes"]["a"]["tags"], json!(["工作","读书"]));
        mutate(&mut f,&json!({"id":"a","op":"save","expectedRevision":1,"patch":{"content":"x","tags":[]}})).unwrap();
        assert_eq!(f["notes"]["a"]["tags"], json!(["工作","读书"]), "a body save never drops tags");
        assert!(mutate(&mut f,&json!({"id":"a","op":"appearance","patch":{"tags":["一二三四五六七八九十一二三四五六七八九十一"]}})).is_err());
        assert!(mutate(&mut f,&json!({"id":"a","op":"appearance","patch":{"starredAt":"yes"}})).is_err());
    }
    #[test]
    fn suggested_tags_require_the_previewed_tags_revision_and_owner() {
        let mut f = file();
        f["notes"]["a"]["tags"] = json!(["工作"]);
        let request = json!({"id":"a","op":"appearance","owner":"note-a","expectedRevision":1,
            "expectedTags":["工作"],"patch":{"tags":["工作","会议"]}});
        for (key, value) in [("owner", json!("main")), ("expectedRevision", json!(2)), ("expectedTags", json!([]))] {
            let mut stale = request.clone();
            stale[key] = value;
            assert!(mutate(&mut f, &stale).unwrap_err().starts_with("VERSION_CONFLICT"));
            assert_eq!(f["notes"]["a"]["tags"], json!(["工作"]));
        }
        let result = mutate(&mut f, &request).unwrap();
        assert_eq!(result["tags"], json!(["工作","会议"]));
        assert_eq!(result["revision"], 1);
        assert_eq!(result["content"], "草稿");
        assert!(mutate(&mut f, &request).is_err());
    }
    #[test]
    fn revert_restores_text_and_needs_an_active_note() {
        let mut f = file();
        mutate(&mut f,&json!({"id":"a","op":"revert","expectedRevision":1,"version":{"title":"早","content":"旧正文"}})).unwrap();
        assert_eq!(f["notes"]["a"]["content"], "旧正文");
        assert_eq!(f["notes"]["a"]["revision"], 2);
        assert!(f["notes"]["a"]["editedAt"].as_u64().is_some());
        mutate(&mut f, &json!({"id":"a","op":"archive","expectedRevision":2})).unwrap();
        assert!(mutate(&mut f,&json!({"id":"a","op":"revert","expectedRevision":3,"version":{"title":"","content":""}})).is_err());
    }
    #[test]
    fn invalid_migration_preserves_data() {
        assert!(normalize(&mut json!({"notes":[]})).is_err());
        assert!(normalize(&mut json!({"version":3,"notes":{}})).is_err());
    }
    #[test]
    fn appearance_updates_do_not_conflict_with_or_get_overwritten_by_body_drafts() {
        let mut f = file();
        mutate(
            &mut f,
            &json!({"id":"a","op":"appearance","patch":{"theme":"sky"}}),
        )
        .unwrap();
        assert_eq!(f["notes"]["a"]["revision"], 1);
        mutate(&mut f,&json!({"id":"a","op":"save","expectedRevision":1,"patch":{"content":"new draft","theme":"paper"}})).unwrap();
        assert_eq!(f["notes"]["a"]["theme"], "sky");
        assert_eq!(f["notes"]["a"]["content"], "new draft");
        assert!(mutate(
            &mut f,
            &json!({"id":"a","op":"appearance","patch":{"customColor":"invalid"}})
        )
        .is_err());
    }
    #[test]
    fn agent_versions_can_be_restored_without_reopening_windows() {
        let mut f = file();
        let mut write = json!({"id":"a","op":"save","expectedRevision":1,"source":"agent","client":"Test Client","access":{"scope":"selected","tags":["shared"]},"patch":{"content":"agent change"}});
        f["notes"]["a"]["tags"] = json!(["shared"]);
        // Tag revocation doesn't bump the body revision; check again when applying a reviewed write.
        assert!(crate::integration::in_scope(&write["access"], &f["notes"]["a"]));
        f["notes"]["a"]["tags"] = json!([]);
        assert!(mutate(&mut f,&write).unwrap_err().contains("OUT_OF_SCOPE"));
        write["access"]["noteIds"] = json!(["a"]);
        mutate(&mut f,&write).unwrap();
        assert_eq!(f["history"][0]["client"], "Test Client");
        let at = f["history"][0]["at"].clone();
        mutate(
            &mut f,
            &json!({"id":"a","op":"undo","expectedRevision":2,"historyId":at}),
        )
        .unwrap();
        assert_eq!(f["notes"]["a"]["content"], "草稿");
        assert_eq!(f["notes"]["a"]["placement"], "center");
        assert_eq!(f["notes"]["a"]["revision"], 3);
        mutate(&mut f,&json!({"id":"b","op":"create","source":"agent","note":{"title":"new","content":"original"}})).unwrap();
        let at = f["history"].as_array().unwrap().last().unwrap()["at"].clone();
        mutate(
            &mut f,
            &json!({"id":"b","op":"undo","expectedRevision":1,"historyId":at}),
        )
        .unwrap();
        assert_eq!(f["notes"]["b"]["lifecycle"], "trash");
        assert_eq!(f["notes"]["b"]["content"], "original");
    }
    #[test]
    fn checklist_toggle_from_preview_and_board_changes_only_the_checked_marker() {
        for (owner, collapsed) in [("preview-shared", true), ("main", false)] {
            let mut f = file();
            f["notes"]["a"]["window"]["collapsed"] = json!(collapsed);
            let body = "第一行\r\n  12)\t[ ]  核对 [x] 项\t\r\n- [ ] 其他";
            f["notes"]["a"]["content"] = json!(body);
            let save = json!({"op":"save","owner":owner,"id":"a","expectedRevision":1,"patch":{"content":"替换全文"}});
            assert!(mutate(&mut f, &save).unwrap_err().starts_with("EDITOR_MOVED"));
            let req = json!({"op":"toggleTask","owner":owner,"id":"a","expectedRevision":1,
                "task":{"lineIndex":1,"text":"核对 [x] 项","checked":false},"patch":{"content":"替换全文","title":"改名"}});
            let updated = mutate(&mut f, &req).unwrap();
            assert_eq!(updated["content"], body.replacen("[ ]", "[x]", 1));
            assert_eq!(updated["title"], "旧便签");
            assert_eq!(updated["revision"], 2);
            assert!(updated["editedAt"].is_u64());
            assert!(mutate(&mut f, &req).unwrap_err().starts_with("VERSION_CONFLICT"));
            assert!(mutate(&mut f, &save).unwrap_err().starts_with("VERSION_CONFLICT"));
        }
    }

    #[test]
    fn checklist_toggle_round_trips_empty_tasks_without_trailing_spaces() {
        for eol in ["\n", "\r\n"] {
            let mut f = file();
            let body = ["前文📌", "- [ ]", "- [x]"].join(eol);
            f["notes"]["a"]["content"] = json!(body);
            for (revision, checked) in [(1, false), (2, true)] {
                let req = json!({"op":"toggleTask","owner":"main","id":"a","expectedRevision":revision,
                    "task":{"lineIndex":1,"text":"","checked":checked}});
                let saved = mutate(&mut f, &req).unwrap();
                let expected = if checked { body.clone() } else { body.replacen("[ ]", "[x]", 1) };
                assert_eq!(saved["content"], expected);
            }
        }
    }

    #[test]
    fn checklist_toggle_waits_for_the_draft_in_either_editor() {
        let drafts = Drafts::default();
        for owner in ["main", "note-a"] {
            drafts.0.lock().unwrap().insert("a".into(), owner.into());
            for surface in ["main", "preview-shared"] {
                let mut req = json!({"op":"toggleTask","owner":surface,"source":"ui","id":"a"});
                assert!(check_draft(&req, &drafts).unwrap_err().starts_with("EDITOR_BUSY"));
                req["id"] = json!("b");
                check_draft(&req, &drafts).unwrap();
            }
        }
    }

    #[test]
    fn checklist_toggle_rejects_changed_rows_fences_and_archived_notes() {
        let mut f = file();
        f["notes"]["a"]["content"] = json!("- [ ] changed\n~~~md\n- [ ] example\n~~~\n* [X] done");
        let mut req = json!({"op":"toggleTask","owner":"main","id":"a","expectedRevision":1});
        for (line, text, checked) in [(0,"old",false), (0,"changed",true), (2,"example",false), (12,"",false)] {
            req["task"] = json!({"lineIndex":line,"text":text,"checked":checked});
            let original = f.clone();
            assert!(mutate(&mut f, &req).unwrap_err().starts_with("TASK_CHANGED"));
            assert_eq!(f, original);
        }
        req["task"] = json!({"lineIndex":4,"text":"done","checked":true});
        assert!(mutate(&mut f, &req).unwrap()["content"].as_str().unwrap().ends_with("* [ ] done"));
        f["notes"]["a"]["lifecycle"] = json!("archived");
        req["expectedRevision"] = json!(2);
        req["task"]["checked"] = json!(false);
        let original = f.clone();
        assert!(mutate(&mut f, &req).is_err());
        assert_eq!(f, original);
    }

    #[test]
    fn agent_toggle_and_undo_preserve_desktop_reminder_and_other_edits() {
        let mut f = file();
        let body = "题目📌\r\n- [X] 会议\r\n另一行";
        let reminder = json!({"at":888,"state":"pending"});
        f["notes"]["a"]["content"] = json!(body);
        f["notes"]["a"]["reminder"] = reminder.clone();
        f["notes"]["a"]["window"]["edge"] = json!("left");
        let mut req = json!({"op":"toggleTask","source":"agent","client":"Agent","id":"a","expectedRevision":1,
            "task":{"lineIndex":1,"text":"会议","checked":true}});
        assert!(mutate(&mut f,&req).is_err());
        req["access"] = json!({"enabled":true,"write":true,"scope":"active"});
        let drafts = Drafts::default();
        drafts.0.lock().unwrap().insert("a".into(),"note-a".into());
        assert!(check_draft(&req,&drafts).unwrap_err().starts_with("EDITOR_BUSY"));
        drafts.0.lock().unwrap().clear();
        check_draft(&req,&drafts).unwrap();
        let changed = mutate(&mut f,&req).unwrap();
        assert_eq!(changed["content"],body.replace("[X]","[ ]"));
        assert_eq!(changed["revision"],2);
        assert!(mutate(&mut f,&req).unwrap_err().starts_with("VERSION_CONFLICT"));
        assert_eq!(f["history"][0]["op"],"toggleTask");
        let undo = json!({"op":"undo","id":"a","expectedRevision":3,"historyId":f["history"][0]["at"]});
        mutate(&mut f,&json!({"op":"save","id":"a","expectedRevision":2,"patch":{
            "content":body.replace("[X]","[ ]").replace("另一行","已编辑"),"title":"新标题"}})).unwrap();
        let restored = mutate(&mut f,&undo).unwrap();
        assert_eq!(restored["content"],body.replace("另一行","已编辑"));
        assert_eq!(restored["title"],"新标题");
        assert_eq!(restored["revision"],4);
        assert_eq!(restored["placement"],"desktop");
        assert_eq!(restored["reminder"],reminder);
        assert_eq!(restored["window"]["edge"],"left");
        let mut repeated = undo;
        repeated["expectedRevision"] = json!(4);
        assert!(mutate(&mut f,&repeated).unwrap_err().starts_with("TASK_CHANGED"));
    }

    #[test]
    fn metadata_during_draft_preserves_body_and_revokes_tag_scope() {
        let mut f = file();
        f["notes"]["a"]["tags"] = json!(["shared"]);
        f["notes"]["a"]["editedAt"] = json!(123);
        let drafts = Drafts::default();
        drafts.0.lock().unwrap().insert("a".into(),"main".into());
        let mut req = json!({"id":"a","op":"appearance","source":"agent",
            "access":{"enabled":true,"write":true,"scope":"selected","tags":["shared"]},
            "patch":{"starredAt":55,"tags":["local"],"customColor":"#123456","theme":"custom"}});
        check_draft(&req,&drafts).unwrap();
        let changed = mutate(&mut f,&req).unwrap();
        assert_eq!(changed["content"],"草稿");
        assert_eq!(changed["revision"],1);
        assert_eq!(changed["editedAt"],123);
        assert_eq!(changed["starredAt"],55);
        assert_eq!(changed["tags"],json!(["local"]));
        assert_eq!(mutate(&mut f,&req).unwrap_err(),"NOT_FOUND_OR_OUT_OF_SCOPE");
        for patch in [json!({}),json!({"title":"bad"}),json!({"opacity":0.2}),json!({"theme":"bad"})] {
            req["patch"] = patch;
            assert!(check_draft(&req,&drafts).is_err());
        }
        let saved = mutate(&mut f,&json!({"id":"a","op":"save","expectedRevision":1,"patch":{"content":"new"}})).unwrap();
        assert_eq!(saved["tags"],json!(["local"]));
    }

    #[test]
    fn collapsed_desktop_notes_are_edited_by_the_center() {
        let mut f = file();
        mutate(&mut f,&json!({"id":"a","op":"window","patch":{"window":{"collapsed":true,"width":420,"height":560}}})).unwrap();
        assert_eq!(f["notes"]["a"]["revision"], 1, "geometry must not bump the body revision");
        assert!(mutate(&mut f,&json!({"id":"a","op":"save","owner":"note-a","expectedRevision":1,"patch":{"content":"capsule"}})).is_err());
        mutate(&mut f,&json!({"id":"a","op":"save","owner":"main","expectedRevision":1,"patch":{"content":"center"}})).unwrap();
        // A stale window write never conflicts with or overwrites the body.
        mutate(&mut f,&json!({"id":"a","op":"window","expectedRevision":0,"patch":{"window":{"collapsed":false,"width":420,"height":560}}})).unwrap();
        assert_eq!(f["notes"]["a"]["content"], "center");
        assert!(mutate(&mut f,&json!({"id":"a","op":"save","owner":"main","expectedRevision":2,"patch":{"content":"late center"}})).is_err());
        mutate(&mut f,&json!({"id":"a","op":"save","owner":"note-a","expectedRevision":2,"patch":{"content":"window"}})).unwrap();
    }
    #[test]
    fn editor_location_changes_reject_old_writes() {
        let mut f = file();
        assert!(mutate(&mut f,&json!({"id":"a","op":"save","owner":"main","expectedRevision":1,"patch":{"content":"wrong editor"}})).is_err());
        mutate(
            &mut f,
            &json!({"id":"a","op":"center","expectedRevision":1}),
        )
        .unwrap();
        assert!(mutate(&mut f,&json!({"id":"a","op":"save","owner":"note-a","expectedRevision":2,"patch":{"content":"old window"}})).is_err());
        mutate(&mut f,&json!({"id":"a","op":"save","owner":"main","expectedRevision":2,"patch":{"content":"center"}})).unwrap();
        assert_eq!(f["notes"]["a"]["content"], "center");
    }
}
