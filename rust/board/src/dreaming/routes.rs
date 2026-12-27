//! `/api/dreaming...` in board mode, after the board's gate (`answer_dreaming` in `rust/src/board_mode.rs`: Host,
//! Origin, JSON body type, and who may change something).

use std::sync::Arc;

use serde_json::{Value, json};

use super::{Dreaming, Fail, store};

pub fn claims(parts: &[String]) -> bool {
    parts.first().is_some_and(|p| p == "dreaming")
}

/// The status and answer. Blocking work goes to the blocking pool here.
pub async fn answer(d: &Arc<Dreaming>, method: &str, parts: &[String], body: &[u8]) -> (u16, Value) {
    if method == "POST" && parts.len() == 2 && parts[1] == "run" {
        if let Err((status, e)) = d.begin().await {
            return (status, json!({ "error": e }));
        }
        let d = d.clone();
        return match tokio::task::spawn_blocking(move || d.view()).await {
            Ok(Ok(v)) => (202, v),
            Ok(Err((status, e))) => (status, json!({ "error": e })),
            Err(e) => (500, json!({ "error": e.to_string() })),
        };
    }
    let (d, method, parts, body) = (d.clone(), method.to_string(), parts.to_vec(), body.to_vec());
    let r = tokio::task::spawn_blocking(move || {
        let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
        match (method.as_str(), &parts[1..]) {
            ("GET", []) => d.view().map(|v| (200, v)),
            ("PATCH", []) => {
                let b: Value = serde_json::from_slice(&body).ok().filter(Value::is_object).ok_or((400, "the body must be a JSON object".to_string()))?;
                d.change_settings(&b).map(|v| (200, v))
            }
            ("GET", ["days", date]) => {
                if *date != "latest" && !store::is_date(date) {
                    return Err((400, "the date must look like 2026-12-26".to_string()));
                }
                d.day_view(date)?.map(|v| (200, v)).ok_or_else(|| (404, if *date == "latest" { "No night has run yet".to_string() } else { format!("Nothing is kept for {date}") }))
            }
            ("GET", ["suggestions", slug]) => d.suggested(slug).map(|v| (200, v)),
            ("POST", ["suggestions", slug, id, act @ ("start" | "no" | "undo")]) => d.answer_suggestion(slug, id, act).map(|v| (200, v)),
            ("POST", ["changes", id, act @ ("undo" | "redo")]) => d.undo(id, *act == "redo").map(|v| (200, v)),
            _ => Err((404, "not found".to_string())),
        }
    })
    .await
    .unwrap_or_else(|e| Err::<(u16, Value), Fail>((500, e.to_string())));
    r.unwrap_or_else(|(status, e)| (status, json!({ "error": e })))
}
