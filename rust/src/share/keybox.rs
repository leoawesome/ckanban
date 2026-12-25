//! A colleague fills in the AI's key box on the shared ticket: saved for the board at once, never over a key it has, and
//! the user gets one alert. Values go into the board's store and nowhere else: no answer, event, alert or log holds one.

use std::sync::Arc;

use ckanban_board::tickets::routes::KeyBoxRefusal;
use ckanban_core::time::now_ms;
use serde_json::{Map, Value, json};

use super::store::KeyAlert;
use super::{Refused, Shares, Visitor, error, now_iso};
use crate::passes::colleague_name_error;

const VALUE_MAX: usize = 8_000;

impl Shares {
    /// `POST /api/share/:sid/keys/:uuid`. Blocking.
    pub(super) fn fill_keys(self: &Arc<Self>, v: &Visitor, uuid: &str, body: &Value) -> Result<Vec<String>, Refused> {
        let (s, p) = (&v.share, &v.person);
        let b = self.board().ok_or_else(|| error(503, "the board is still starting; try again in a moment"))?;
        if !self.store.count("keys", &p.id, 10, now_ms()) {
            return Err(error(429, "that was a lot of tries; wait ten minutes and try again"));
        }
        let given = body.get("keys").and_then(Value::as_object).ok_or_else(|| error(400, "send the keys"))?;
        let blank = |v: &Value| v.as_str().is_some_and(|v| v.trim().is_empty());
        let given: Map<String, Value> = given.iter().filter(|(_, v)| !blank(v)).map(|(k, v)| (k.clone(), v.clone())).collect();
        if given.is_empty() {
            return Err(error(400, "paste at least one key"));
        }
        if given.values().any(|v| v.as_str().is_some_and(|v| v.chars().count() > VALUE_MAX)) {
            return Err(error(400, "a key is at most 8,000 characters"));
        }
        // Removed while the keys came in.
        if !self.is_in(&s.id, &p.id) {
            return Err(error(404, "not found"));
        }
        let by = json!({ "id": p.id, "name": p.name });
        let (saved, told) = b.writes.colleague_keys(&s.profile, &s.ticket_id, uuid, &given, by).map_err(|e| match e {
            KeyBoxRefusal::NotOpen => error(404, "not found"),
            KeyBoxRefusal::Answered => (409, json!({ "error": "somebody filled in this box already", "code": "answered" })),
            KeyBoxRefusal::Taken(names) => (409, json!({ "error": "the board has a key with this name already; nothing was saved", "code": "taken", "names": names })),
            KeyBoxRefusal::Unlike(names) => {
                let owner = Some(self.owner_name()).filter(|o| !o.trim().is_empty()).unwrap_or_else(|| "the owner of the ticket".into());
                let (them, this) = if names.len() == 1 { ("doesn't look like a key", "this one") } else { ("don't look like keys", "these") };
                (400, json!({ "error": format!("what you gave for {} {them}. Only {owner} can save {this}", names.join(", ")), "code": "unlike", "names": names }))
            }
            KeyBoxRefusal::No(status, e) => error(status, e),
        })?;
        let a = KeyAlert { at: now_iso(), name: p.name.clone(), keys: saved.clone(), told };
        // Told by the alerts' next look, or in the morning; kept on the disk until then. Can't it be kept, then now.
        let kept = self.store.edit(&s.id, |x| {
            x.key_alerts.push(a.clone());
            Ok(())
        });
        if kept.is_err() {
            self.tell_keys(s, &a);
        }
        Ok(saved)
    }

    /// Each key box in a chat page says which names the board has and which can't be saved from here. Blocking.
    pub(super) fn mark_key_boxes(&self, slug: &str, chat: &mut Value) {
        for ask in chat.get_mut("entries").and_then(Value::as_array_mut).into_iter().flatten().filter_map(|e| e.get_mut("keys")).filter(|k| k.is_object()) {
            let names: Vec<String> = ask.get("keys").and_then(Value::as_array).into_iter().flatten().filter_map(|k| k.get("envName")?.as_str()).map(str::to_string).collect();
            // A list that can't be read: none can be saved now either.
            let taken = self.board().and_then(|b| b.taken_keys(slug, &names)).unwrap_or_else(|| names.clone());
            ask["refused"] = json!(names.iter().filter(|n| colleague_name_error(n).is_some()).collect::<Vec<_>>());
            ask["taken"] = json!(taken);
        }
    }
}
