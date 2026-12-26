//! How a ticket is now, in the few words of the page, for one ticket and for all boards together. From memory (the
//! index), by the Inbox's own rules, so the page and the Inbox never say different things.

use serde_json::{Map, Value, json};

use super::ChatPage;
use crate::index::view::attention_of;

/// The finished tickets of today the list shows at most; the counts say how many there are.
const DONE_MAX: usize = 60;

/// The page's word for what a ticket needs: `asks`, `check` or `stuck`.
pub fn state_of(attention_kind: &str) -> &'static str {
    match attention_kind {
        "review" => "check",
        "blocked" | "failed" | "limit" | "stalled" => "stuck",
        _ => "asks",
    }
}

impl ChatPage {
    /// One ticket as a line shows it; `state` `gone` when it was deleted.
    pub fn ticket(&self, board: &str, id: &str) -> Value {
        let index = &self.d.core.index;
        let list = index.list(board);
        let profile = self.data().profile(board).map(|p| p.record.0).unwrap_or_default();
        let name = profile.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(board).to_string();
        let Some(t) = list.get(id) else {
            return json!({ "board": board, "boardName": name, "id": id, "title": null, "state": "gone", "status": null, "label": null, "ask": null, "who": null, "at": null });
        };
        let live = &*self.d.core.reads.live;
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
        let (attention, _) = attention_of(index.root(), board, &list, t, live, session.as_ref());
        let works = || live.running(board, id) || (t.main && list.direct_tasks(id).any(|k| live.running(board, &k.id)));
        let (state, at) = match attention["kind"].as_str() {
            Some(kind) => (state_of(kind), attention["since"].clone()),
            None if t.status == "done" => ("done", t.get("doneAt").cloned().unwrap_or(Value::Null)),
            None if works() => ("working", t.get("runStartedAt").cloned().unwrap_or(Value::Null)),
            None => ("waiting", t.get("updatedAt").cloned().unwrap_or(Value::Null)),
        };
        json!({
            "board": board, "boardName": name, "id": id, "title": t.title, "state": state, "status": t.status,
            "label": attention["label"], "ask": crate::index::routes::ask_of(t, &attention, session.as_ref()),
            "who": index.people(board).sits(&list, t, &profile), "at": at,
        })
    }

    /// `GET /api/chat-page/tickets`: every board's tickets that need the user, are ready to check or work now, and
    /// what was done since `since` (the page sends its own midnight).
    pub fn all_tickets(&self, since: &str) -> Value {
        let reads = &self.d.core.reads;
        let handed = self.handed();
        let mut out: Vec<Value> = Vec::new();
        let mut seen: std::collections::HashSet<(String, String)> = Default::default();
        let mut boards: std::collections::HashMap<String, (Map<String, Value>, crate::index::desk::People)> = Default::default();
        let mut row = |r: &Value, state: &str, label: Value, line: Value, at: Value| {
            let (Some(slug), Some(id)) = (r["profile"].as_str(), r["id"].as_str()) else { return };
            if !seen.insert((slug.into(), id.into())) {
                return;
            }
            let (profile, people) = boards.entry(slug.into()).or_insert_with(|| (self.data().profile(slug).map(|p| p.record.0).unwrap_or_default(), self.d.core.index.people(slug)));
            let list = self.d.core.index.list(slug);
            let Some(t) = list.get(id) else { return };
            out.push(json!({
                "board": slug, "boardName": r["profileName"], "id": id, "title": t.title, "state": state, "status": t.status,
                "label": label, "ask": line, "who": people.sits(&list, t, profile), "at": at, "by": handed.get(&(slug.to_string(), id.to_string())),
            }));
        };
        if let (_, Value::Array(rows)) = reads.inbox() {
            for r in rows.iter().filter(|r| r["snoozedUntil"].is_null()) {
                let a = &r["attention"];
                row(r, state_of(a["kind"].as_str().unwrap_or("")), a["label"].clone(), r["ask"].clone(), a["since"].clone());
            }
        }
        let (status, v) = reads.since(&format!("scope=since&limit={DONE_MAX}&since={since}"));
        if status == 200 {
            for r in v["tickets"].as_array().into_iter().flatten() {
                match r["group"].as_str() {
                    Some("working") => row(r, "working", Value::Null, r["line"].clone(), r["at"].clone()),
                    Some("finished") if r["status"] == "done" => row(r, "done", Value::Null, Value::Null, r["at"].clone()),
                    _ => {}
                }
            }
        }
        json!({ "tickets": out })
    }
}
