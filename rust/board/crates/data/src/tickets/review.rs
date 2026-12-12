//! Line comments sent from the Changes tab, kept on the ticket as `review` so every device shows them and Claude can
//! mark each one fixed or open (`reviewAnswers`, sent by the `answer_review` tool). Comments not sent yet stay in the
//! browser; only the sent list lives here. Both fields are small and capped: they sit in `ticket.md`'s front matter,
//! which the index parses.

use serde_json::{Map, Value, json};

/// The most sent comments a ticket keeps (the Changes tab drops the oldest fixed ones first).
pub const MAX_COMMENTS: usize = 50;
const MAX_ID: usize = 40;
const MAX_PATH: usize = 500;
const MAX_CODE: usize = 500;
const MAX_TEXT: usize = 4000;
const MAX_NOTE: usize = 1000;
/// A comment's state: `sent` (waiting for Claude), `fixed` or `open`.
pub const STATES: [&str; 3] = ["sent", "fixed", "open"];

fn text<'a>(o: &'a Map<String, Value>, k: &str, max: usize, need: bool, i: usize) -> Result<Option<&'a str>, String> {
    match o.get(k) {
        None | Some(Value::Null) if !need => Ok(None),
        Some(Value::String(s)) if s.chars().count() <= max && (!need || !s.trim().is_empty()) => Ok(Some(s)),
        Some(Value::String(_)) if need => Err(format!("review[{i}].{k} must be 1 to {max} characters")),
        Some(Value::String(_)) => Err(format!("review[{i}].{k} must be at most {max} characters")),
        _ => Err(format!("review[{i}].{k} must be a text")),
    }
}

/// The user's whole sent list, checked and trimmed to the fields kept; an empty list clears it (null).
pub fn clean_review(v: &Value) -> Result<Value, String> {
    let items = match v {
        Value::Null => return Ok(Value::Null),
        Value::Array(a) => a,
        _ => return Err("review must be a list of comments or null".into()),
    };
    if items.len() > MAX_COMMENTS {
        return Err(format!("review keeps at most {MAX_COMMENTS} comments"));
    }
    let mut out = Vec::with_capacity(items.len());
    let mut seen = std::collections::HashSet::new();
    for (i, c) in items.iter().enumerate() {
        let Some(o) = c.as_object() else { return Err(format!("review[{i}] must be an object")) };
        let id = text(o, "id", MAX_ID, true, i)?.unwrap_or_default();
        if !seen.insert(id.to_string()) {
            return Err(format!("review[{i}].id {id} is used twice"));
        }
        let path = text(o, "path", MAX_PATH, true, i)?.unwrap_or_default();
        let line = o.get("line").and_then(Value::as_u64).filter(|n| (1..=10_000_000).contains(n));
        let Some(line) = line else { return Err(format!("review[{i}].line must be a line number")) };
        let code = text(o, "code", MAX_CODE, false, i)?.unwrap_or_default();
        let body = text(o, "text", MAX_TEXT, true, i)?.unwrap_or_default();
        let state = o.get("state").and_then(Value::as_str).filter(|s| STATES.contains(s));
        let Some(state) = state else { return Err(format!("review[{i}].state must be sent, fixed or open")) };
        let mut m = Map::new();
        m.insert("id".into(), id.into());
        m.insert("path".into(), path.into());
        m.insert("line".into(), line.into());
        m.insert("code".into(), code.into());
        m.insert("text".into(), body.into());
        m.insert("state".into(), state.into());
        if let Some(n) = text(o, "note", MAX_NOTE, false, i)?.filter(|n| !n.trim().is_empty()) {
            m.insert("note".into(), n.trim().into());
        }
        out.push(Value::Object(m));
    }
    Ok(if out.is_empty() { Value::Null } else { Value::Array(out) })
}

/// One answer: a comment's id, fixed or not, and a short note.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub id: String,
    pub fixed: bool,
    pub note: Option<String>,
}

/// `reviewAnswers`: `[{ id, fixed, note? }]`, 1 to 50 of them.
pub fn parse_answers(v: &Value) -> Result<Vec<Answer>, String> {
    let Some(items) = v.as_array().filter(|a| !a.is_empty() && a.len() <= MAX_COMMENTS) else {
        return Err(format!("reviewAnswers must list 1 to {MAX_COMMENTS} answers"));
    };
    items
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let o = a.as_object().ok_or_else(|| format!("reviewAnswers[{i}] must be an object"))?;
            let id = o.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && s.len() <= MAX_ID);
            let id = id.ok_or_else(|| format!("reviewAnswers[{i}].id must be a comment id"))?;
            let fixed = o.get("fixed").and_then(Value::as_bool).ok_or_else(|| format!("reviewAnswers[{i}].fixed must be true or false"))?;
            let note = match o.get("note") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s.chars().count() <= MAX_NOTE => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
                _ => return Err(format!("reviewAnswers[{i}].note must be a text of at most {MAX_NOTE} characters")),
            };
            Ok(Answer { id: id.to_string(), fixed, note })
        })
        .collect()
}

/// The ticket's sent list with the answers applied, and the answer ids it doesn't hold. A note replaces the old one;
/// an answer without a note keeps it when the state stays, and clears it when the state changes.
pub fn apply_answers(current: Option<&Value>, answers: &[Answer]) -> (Value, Vec<String>) {
    let mut list: Vec<Value> = current.and_then(Value::as_array).cloned().unwrap_or_default();
    let mut unknown = Vec::new();
    for a in answers {
        let Some(Value::Object(c)) = list.iter_mut().find(|c| c.get("id").and_then(Value::as_str) == Some(a.id.as_str())) else {
            unknown.push(a.id.clone());
            continue;
        };
        let state = if a.fixed { "fixed" } else { "open" };
        let changed = c.get("state").and_then(Value::as_str) != Some(state);
        c.insert("state".into(), state.into());
        match &a.note {
            Some(n) => {
                c.insert("note".into(), n.clone().into());
            }
            None if changed => {
                c.remove("note");
            }
            None => {}
        }
    }
    (if list.is_empty() { Value::Null } else { json!(list) }, unknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(extra: Value) -> Value {
        let mut c = json!({ "id": "c1", "path": "src/a.ts", "line": 3, "code": "x()", "text": "Rename this", "state": "sent" });
        for (k, v) in extra.as_object().unwrap() {
            c[k] = v.clone();
        }
        json!([c])
    }

    #[test]
    fn a_good_list_keeps_only_its_fields() {
        let v = clean_review(&one(json!({ "note": "  done ", "extra": 1 }))).unwrap();
        assert_eq!(v, json!([{ "id": "c1", "path": "src/a.ts", "line": 3, "code": "x()", "text": "Rename this", "state": "sent", "note": "done" }]));
        assert_eq!(clean_review(&json!([])).unwrap(), Value::Null);
        assert_eq!(clean_review(&Value::Null).unwrap(), Value::Null);
    }

    #[test]
    fn bad_lists_are_refused() {
        for bad in [
            json!("x"),
            one(json!({ "line": 0 })),
            one(json!({ "line": "3" })),
            one(json!({ "text": "  " })),
            one(json!({ "state": "done" })),
            one(json!({ "id": "x".repeat(41) })),
            one(json!({ "code": "x".repeat(501) })),
            one(json!({ "path": 3 })),
        ] {
            assert!(clean_review(&bad).is_err(), "{bad}");
        }
        let twice = json!([one(json!({}))[0].clone(), one(json!({}))[0].clone()]);
        assert!(clean_review(&twice).unwrap_err().contains("twice"));
        let many: Vec<Value> = (0..51).map(|i| one(json!({ "id": format!("c{i}") }))[0].clone()).collect();
        assert!(clean_review(&json!(many)).is_err());
    }

    #[test]
    fn answers_mark_comments_and_name_unknown_ids() {
        let list = clean_review(&one(json!({}))).unwrap();
        let a = parse_answers(&json!([{ "id": "c1", "fixed": true, "note": "Renamed" }, { "id": "zz", "fixed": false }])).unwrap();
        let (v, unknown) = apply_answers(Some(&list), &a);
        assert_eq!((v[0]["state"].as_str(), v[0]["note"].as_str()), (Some("fixed"), Some("Renamed")));
        assert_eq!(unknown, vec!["zz".to_string()]);
        // The user reopens it without a note: the old note goes with the old state.
        let (v, _) = apply_answers(Some(&v), &parse_answers(&json!([{ "id": "c1", "fixed": false }])).unwrap());
        assert_eq!((v[0]["state"].as_str(), v[0].get("note")), (Some("open"), None));
    }

    #[test]
    fn bad_answers_are_refused() {
        for bad in [json!([]), json!({}), json!([{ "id": "c1" }]), json!([{ "fixed": true }]), json!([{ "id": "c1", "fixed": "yes" }])] {
            assert!(parse_answers(&bad).is_err(), "{bad}");
        }
    }
}
