//! MCP arguments and queries. Callers pass only notes visible to this client.
use crate::{journal::checklist_items, notes};
use serde_json::{json, Value};
use std::collections::HashSet;

fn fields(args: &Value, allowed: &[&str]) -> Result<(), String> {
    for key in args.as_object().ok_or("Expected an object")?.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("Unknown argument: {key}"));
        }
    }
    Ok(())
}

fn edited(n: &Value) -> u64 {
    n["editedAt"]
        .as_u64()
        .or_else(|| n["updatedAt"].as_u64())
        .unwrap_or_default()
}

fn sorted<'a>(notes: impl Iterator<Item = &'a Value>) -> Vec<&'a Value> {
    let mut result: Vec<_> = notes.collect();
    result.sort_by_key(|n| (std::cmp::Reverse(edited(n)), n["id"].as_str()));
    result
}

fn metadata(n: &Value) -> Value {
    let content = n["content"].as_str().unwrap_or_default();
    let mut open = 0;
    let mut total = 0;
    for item in checklist_items(content) {
        total += 1;
        if !item.checked {
            open += 1;
        }
    }
    json!({
        "id":n["id"],"title":n["title"],"revision":n["revision"],"lifecycle":n["lifecycle"],
        "placement":n["placement"],"tags":n.get("tags").cloned().unwrap_or_else(||json!([])),
        "starredAt":n["starredAt"],"editedAt":edited(n),"updatedAt":n["updatedAt"],
        "snippet":content.chars().take(160).collect::<String>(),
        "openTasks":open,"totalTasks":total,
        "reminderAt":n["reminder"]["at"],"reminderState":n["reminder"]["state"]
    })
}

fn tagged(n: &Value, args: &Value) -> bool {
    args.get("tag")
        .is_none_or(|tag| n["tags"].as_array().is_some_and(|ts| ts.contains(tag)))
}

fn validate_tag(args: &Value) -> Result<(), String> {
    if args
        .get("tag")
        .is_some_and(|t| t.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err("Invalid tag".into());
    }
    Ok(())
}

pub fn list_notes<'a>(
    notes: impl Iterator<Item = &'a Value>,
    args: &Value,
    search: bool,
) -> Result<Value, String> {
    fields(
        args,
        &[
            "tag",
            "starred",
            "hasOpenTasks",
            "hasReminder",
            "placement",
            "lifecycle",
            "updatedSince",
            "limit",
            "query",
            "match",
        ],
    )?;
    validate_tag(args)?;
    if !search && (args.get("query").is_some() || args.get("match").is_some())
        || args.get("query").is_some_and(|q| !q.is_string())
        || args
            .get("match")
            .is_some_and(|m| !matches!(m.as_str(), Some("all" | "substring")))
    {
        return Err("Invalid search arguments".into());
    }
    for key in ["starred", "hasOpenTasks", "hasReminder"] {
        if args.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(format!("Invalid {key}"));
        }
    }
    if args
        .get("placement")
        .is_some_and(|p| !matches!(p.as_str(), Some("center" | "desktop")))
        || args
            .get("lifecycle")
            .is_some_and(|p| !matches!(p.as_str(), Some("active" | "archived" | "trash")))
        || args.get("updatedSince").is_some_and(|v| !v.is_u64())
    {
        return Err("Invalid placement, lifecycle or updatedSince".into());
    }
    let limit = match args.get("limit") {
        None => {
            if search {
                100
            } else {
                30
            }
        }
        Some(l) => l
            .as_u64()
            .filter(|v| (1..=100).contains(v))
            .ok_or("limit must be 1..100")? as usize,
    };
    let query = args["query"].as_str().unwrap_or_default().to_lowercase();
    let terms = if args["match"] == "all" {
        query.split_whitespace().collect()
    } else {
        vec![query.as_str()]
    };
    let matching = notes.filter(|n| {
        if !tagged(n, args)
            || ["placement", "lifecycle"]
                .iter()
                .any(|k| args.get(*k).is_some_and(|v| v != &n[*k]))
            || args["updatedSince"]
                .as_u64()
                .is_some_and(|since| n["updatedAt"].as_u64().unwrap_or_else(|| edited(n)) < since)
            || args["starred"]
                .as_bool()
                .is_some_and(|v| v != n["starredAt"].is_u64())
            || args["hasReminder"]
                .as_bool()
                .is_some_and(|v| v != n["reminder"].is_object())
        {
            return false;
        }
        if query.is_empty() {
            return true;
        }
        let tags = n["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        let haystack = format!(
            "{}\n{}\n{tags}",
            n["title"].as_str().unwrap_or(""),
            n["content"].as_str().unwrap_or("")
        )
        .to_lowercase();
        terms.iter().all(|word| haystack.contains(word))
    });
    Ok(Value::Array(
        sorted(matching)
            .into_iter()
            .map(metadata)
            .filter(|m| {
                args["hasOpenTasks"]
                    .as_bool()
                    .is_none_or(|v| v == (m["openTasks"] != 0))
            })
            .take(limit)
            .collect(),
    ))
}

pub fn list_tasks<'a>(
    notes: impl Iterator<Item = &'a Value>,
    args: &Value,
) -> Result<Value, String> {
    fields(args, &["tag", "noteId", "checked"])?;
    validate_tag(args)?;
    if args.get("checked").is_some_and(|v| !v.is_boolean())
        || args
            .get("noteId")
            .is_some_and(|v| v.as_str().is_none_or(str::is_empty))
    {
        return Err("Invalid checked or noteId".into());
    }
    let checked = args["checked"].as_bool().unwrap_or(false);
    let mut tasks = vec![];
    for n in sorted(notes.filter(|n| {
        n["lifecycle"] == "active"
            && tagged(n, args)
            && args.get("noteId").is_none_or(|id| id == &n["id"])
    })) {
        for item in checklist_items(n["content"].as_str().unwrap_or("")) {
            if item.checked == checked {
                tasks.push(
                    json!({"noteId":n["id"],"title":n["title"],"revision":n["revision"],
                    "lineIndex":item.line,"text":item.text,"checked":item.checked}),
                );
            }
        }
    }
    Ok(Value::Array(tasks))
}

pub fn active_context<'a>(
    notes: impl Iterator<Item = &'a Value>,
    selected: Option<&str>,
    shown: &HashSet<String>,
) -> Value {
    let mut center = Value::Null;
    let mut desktop = vec![];
    for n in sorted(notes.filter(|n| {
        n["id"]
            .as_str()
            .is_some_and(|id| Some(id) == selected || shown.contains(id))
    })) {
        let Some(id) = n["id"].as_str() else { continue };
        if Some(id) == selected {
            center = metadata(n);
        }
        if n["lifecycle"] == "active"
            && n["placement"] == "desktop"
            && n["window"]["collapsed"] != true
            && shown.contains(id)
        {
            desktop.push(metadata(n));
        }
    }
    json!({"center":center,"desktop":desktop})
}

pub fn task(args: &Value) -> Result<Value, String> {
    fields(
        args,
        &["id", "expectedRevision", "lineIndex", "text", "checked"],
    )?;
    if !args["expectedRevision"].is_u64()
        || !args["lineIndex"].is_u64()
        || !args["text"].is_string()
        || !args["checked"].is_boolean()
    {
        return Err("Expected revision, lineIndex, text and observed checked state".into());
    }
    Ok(json!({"lineIndex":args["lineIndex"],"text":args["text"],"checked":args["checked"]}))
}

pub fn meta(args: &Value, now: u64) -> Result<Value, String> {
    fields(args, &["id", "tags", "starred", "theme", "customColor"])?;
    let mut patch = args.clone();
    patch.as_object_mut().unwrap().remove("id");
    if let Some(starred) = patch.as_object_mut().unwrap().remove("starred") {
        patch["starredAt"] = if starred.as_bool().ok_or("Invalid starred")? {
            json!(now)
        } else {
            Value::Null
        };
    }
    validate_meta(&patch)?;
    Ok(patch)
}

pub fn validate_meta(patch: &Value) -> Result<(), String> {
    fields(patch, &["tags", "starredAt", "theme", "customColor"])?;
    if patch.as_object().unwrap().is_empty() {
        return Err("Missing metadata".into());
    }
    if let Some(tags) = patch.get("tags") {
        let values = tags.as_array().ok_or("Invalid tags")?;
        if values.len() > 12
            || values.iter().any(|v| {
                v.as_str()
                    .is_none_or(|t| t.trim().trim_start_matches('#').trim().is_empty())
            })
        {
            return Err("Expected up to 12 non-empty tags".into());
        }
        notes::clean_tags(tags)?;
    }
    if patch
        .get("starredAt")
        .is_some_and(|v| !(v.is_null() || v.is_u64()))
    {
        return Err("Invalid star".into());
    }
    notes::validate_colors(patch)
}

pub fn save_patch(name: &str, note: &Value, args: &Value) -> Result<Value, String> {
    if note["lifecycle"] != "active" {
        return Err("请先恢复便签".into());
    }
    if !args["expectedRevision"].is_u64() || args["expectedRevision"] != note["revision"] {
        return Err("VERSION_CONFLICT: 请重新读取版本".into());
    }
    let content = note["content"].as_str().ok_or("Invalid content")?;
    match name {
        "replace_in_note" => Ok(json!({"content":replacement(content,args)?})),
        "append_note" => {
            fields(args, &["id", "expectedRevision", "content"])?;
            let suffix = args["content"].as_str().ok_or("content must be a string")?;
            Ok(json!({"content":format!("{content}{suffix}")}))
        }
        "update_note" => {
            fields(args, &["id", "expectedRevision", "title", "content"])?;
            let mut patch = json!({});
            for key in ["title", "content"] {
                if let Some(value) = args.get(key) {
                    patch[key] = json!(value.as_str().ok_or("title/content must be strings")?);
                }
            }
            if patch.as_object().unwrap().is_empty() {
                return Err("Missing title/content".into());
            }
            Ok(patch)
        }
        _ => Err("Unknown tool".into()),
    }
}

fn replacement(content: &str, args: &Value) -> Result<String, String> {
    fields(args, &["id", "expectedRevision", "oldText", "newText"])?;
    let old = args["oldText"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("oldText must be non-empty")?;
    let new = args["newText"].as_str().ok_or("newText must be a string")?;
    // find/rfind also detect overlapping matches, e.g. aa in aaa.
    let first = content.find(old).ok_or("NO_MATCH: 找不到原文")?;
    if content.rfind(old) != Some(first) {
        return Err("MULTIPLE_MATCHES: 请提供唯一的原文".into());
    }
    Ok(content.replacen(old, new, 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<Value> {
        vec![
            json!({"id":"z","lifecycle":"archived","placement":"center","updatedAt":50,"content":"- [ ] hidden"}),
            json!({"id":"b","lifecycle":"active","placement":"desktop","updatedAt":51,"editedAt":50,"window":{"collapsed":true}}),
            json!({"id":"a","title":"Budget","lifecycle":"active","placement":"desktop","tags":["共享"],"revision":5,
                "updatedAt":100,"editedAt":50,"starredAt":1,"reminder":{"at":400,"state":"pending"},
                "content":"📌\r\n- [ ] Review\r\n~~~\r\n- [ ] example\r\n~~~\r\n* [X] Sent"}),
        ]
    }

    #[test]
    fn stable_order_fallback_and_filtered_metadata() {
        let notes = sample();
        let all = list_notes(notes.iter(), &json!({}), false).unwrap();
        assert_eq!(all[0]["id"], "a");
        assert_eq!(all[1]["id"], "b");
        assert_eq!(all[2]["id"], "z");
        let filter = json!({"tag":"共享","placement":"desktop","lifecycle":"active","hasReminder":true,
            "hasOpenTasks":true,"starred":true,"updatedSince":100});
        let result = list_notes(notes.iter(), &filter, false).unwrap();
        assert_eq!(result.as_array().unwrap().len(), 1);
        let first = &result[0];
        assert_eq!(first["openTasks"], 1);
        assert_eq!(first["totalTasks"], 2);
        assert_eq!(first["reminderAt"], 400);
        assert_eq!(first["reminderState"], "pending");
        assert_eq!(first["revision"], 5);
        assert_eq!(first["editedAt"], 50);
        assert!(first.get("content").is_none());
        let filter = json!({"hasOpenTasks":false,"hasReminder":false,"starred":false});
        assert_eq!(
            list_notes(notes.iter(), &filter, false).unwrap()[0]["id"],
            "b"
        );
    }

    #[test]
    fn snippet_and_limits_are_bounded() {
        let notes: Vec<_> = (0..110)
            .map(|i| json!({"id":i.to_string(),"content":"📝".repeat(170),"updatedAt":i}))
            .collect();
        let result = list_notes(notes.iter(), &json!({}), false).unwrap();
        assert_eq!(result.as_array().unwrap().len(), 30);
        assert_eq!(result[0]["snippet"], "📝".repeat(160));
        assert_eq!(result[0]["id"], "109");
        assert_eq!(
            list_notes(notes.iter(), &json!({"limit":100}), false)
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            100
        );
        for arg in [
            json!({"limit":101}),
            json!({"limit":0}),
            json!({"starred":"yes"}),
            json!({"lifecycle":"all"}),
            json!({"updatedSince":-1}),
            json!({"placement":"other"}),
            json!({"tag":null}),
        ] {
            assert!(list_notes(notes.iter(), &arg, false).is_err());
        }
    }

    #[test]
    fn substring_is_default_and_all_terms_span_fields() {
        let notes = sample();
        let search = |q| list_notes(notes.iter(), &q, true).unwrap();
        assert_eq!(search(json!({"query":"uDg"}))[0]["id"], "a");
        assert_eq!(search(json!({"query":"budget Review"})), json!([]));
        assert_eq!(
            search(json!({"query":"budget  REVIEW 共享","match":"all"}))[0]["id"],
            "a"
        );
        assert_eq!(
            search(json!({"query":"budget","hasReminder":false})),
            json!([])
        );
        assert!(list_notes(notes.iter(), &json!({"match":"any"}), true).is_err());
    }

    #[test]
    fn task_rows_are_active_and_match_observed_state() {
        let notes = sample();
        let tasks = |q| list_tasks(notes.iter(), &q).unwrap();
        assert_eq!(
            tasks(json!({})),
            json!([{"noteId":"a","title":"Budget","revision":5,"lineIndex":1,"text":"Review","checked":false}])
        );
        assert_eq!(
            tasks(json!({"tag":"共享","noteId":"a","checked":true}))[0]["lineIndex"],
            5
        );
        assert_eq!(tasks(json!({"noteId":"b"})), json!([]));
        assert_eq!(tasks(json!({"tag":"unshared"})), json!([]));
        assert!(list_tasks(notes.iter(), &json!({"checked":"false"})).is_err());
        assert!(task(&json!({"expectedRevision":1,"lineIndex":0,"text":"x"})).is_err());
        assert!(
            task(&json!({"expectedRevision":1,"lineIndex":-1,"text":"x","checked":false})).is_err()
        );
    }

    #[test]
    fn context_honors_scope_visibility_and_collapsed_state() {
        let notes = sample();
        let shown = ["b".to_string(), "a".to_string()].into_iter().collect();
        let scope = json!({"scope":"selected","tags":["共享"]});
        let result = active_context(
            notes
                .iter()
                .filter(|n| crate::integration::in_scope(&scope, n)),
            Some("b"),
            &shown,
        );
        assert!(result["center"].is_null());
        assert_eq!(result["desktop"].as_array().unwrap().len(), 1);
        assert_eq!(result["desktop"][0]["id"], "a");
        assert_eq!(
            active_context(notes.iter(), Some("b"), &shown)["desktop"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            active_context(notes.iter(), Some("b"), &HashSet::new())["center"]["id"],
            "b"
        );
        assert_eq!(
            active_context(notes.iter(), None, &HashSet::new()),
            json!({"center":null,"desktop":[]})
        );
    }

    #[test]
    fn stale_proposals_are_rejected_before_matching_or_queueing() {
        let notes = sample();
        let note = &notes[2];
        let mut args = json!({"id":"a","oldText":"missing","newText":"new","expectedRevision":4});
        assert!(save_patch("replace_in_note", note, &args)
            .unwrap_err()
            .starts_with("VERSION_CONFLICT"));
        args["expectedRevision"] = json!(5);
        args["oldText"] = json!("Review");
        let patch = save_patch("replace_in_note", note, &args).unwrap();
        assert_eq!(
            patch["content"],
            note["content"].as_str().unwrap().replace("Review", "new")
        );
        assert!(save_patch("update_note", note, &json!({"id":"a","expectedRevision":5})).is_err());
        assert!(save_patch(
            "update_note",
            note,
            &json!({"id":"a","expectedRevision":5,"content":false})
        )
        .is_err());
        assert_eq!(
            save_patch(
                "update_note",
                note,
                &json!({"id":"a","expectedRevision":5,"title":""})
            )
            .unwrap(),
            json!({"title":""})
        );
    }

    #[test]
    fn replacing_requires_one_nonempty_match_including_overlaps() {
        let replace = |old| replacement("甲aaa乙", &json!({"oldText":old,"newText":""}));
        assert_eq!(replace("甲a").unwrap(), "aa乙");
        for invalid in ["", "a", "aa", "missing"] {
            assert!(replace(invalid).is_err());
        }
        assert!(replacement("a", &json!({"oldText":"a","newText":false})).is_err());
    }

    #[test]
    fn metadata_whitelist_and_types() {
        assert_eq!(
            meta(
                &json!({"id":"a","starred":true,"theme":"custom","customColor":"#0044Aa"}),
                88
            )
            .unwrap(),
            json!({"starredAt":88,"theme":"custom","customColor":"#0044Aa"})
        );
        assert_eq!(
            meta(&json!({"id":"a","starred":false,"tags":[]}), 88).unwrap(),
            json!({"starredAt":null,"tags":[]})
        );
        for bad in [
            json!({"id":"a"}),
            json!({"starred":"true"}),
            json!({"tags":[0]}),
            json!({"tags":"x"}),
            json!({"theme":"bad"}),
            json!({"customColor":"#xyzxyz"}),
            json!({"starredAt":42}),
            json!({"opacity":0.4}),
            json!({"content":"body"}),
        ] {
            assert!(meta(&bad, 88).is_err());
        }
    }
}
