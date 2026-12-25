//! Claude's accounts as the run loop sees them (`provider/claude/accounts.rs` picks and changes them): the one line a
//! ticket's chat gets when its run went on with another account, and whether a wait for Claude may end before its reset.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunLoop, obj};
use crate::provider::claude::accounts::{self, ACCOUNT_EVENT};

/// The line of a run's event that says it went on with another account, with its time.
pub fn line_of(ev: &Value) -> Option<(String, String)> {
    let text = |k: &str| ev.get(k).and_then(Value::as_str).map(str::to_string);
    (ev.get("subtype").and_then(Value::as_str) == Some(ACCOUNT_EVENT)).then(|| Some((text("at")?, text("text")?)))?
}

impl RunLoop {
    /// Board `slug`'s Claude runs may use more than one account: waits follow the accounts, not one reset time.
    /// Not while a limit of one model holds back its work: accounts that can work don't end that wait.
    pub fn claude_moves(&self, slug: &str) -> bool {
        accounts::for_run(&(self.opts.key_env)(slug)).is_some_and(|p| !p.one_model_full(ckanban_core::time::now_ms()))
    }

    /// Puts the line in the ticket's chat (`boardNotes`), off the run's task.
    pub(super) fn account_note(self: &Arc<Self>, slug: &str, id: &str, ev: &Value) {
        let Some((at, text)) = line_of(ev) else { return };
        let (me, slug, id) = (self.clone(), slug.to_string(), id.to_string());
        self.rt.spawn_blocking(move || {
            let note = json!({ "at": at, "ticketId": id, "text": text });
            let saved = me.tickets.update_with(&slug, &id, |meta| {
                let mut notes = meta.get("boardNotes").and_then(Value::as_array).cloned().unwrap_or_default();
                if notes.contains(&note) {
                    return Ok(Map::new());
                }
                notes.push(note);
                let keep = notes.len().saturating_sub(30);
                Ok(obj(json!({ "boardNotes": notes[keep..].to_vec() })))
            });
            if let Err((_, e)) = saved {
                eprintln!("[board] {slug}/{id}: account note not saved: {e}");
            }
        });
    }
}
