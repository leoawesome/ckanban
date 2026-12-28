//! The helper plugged into the Rust board (`rust/src/board_mode.rs` makes these): tickets and boards from the index
//! and the ticket writes, live state through `Live`, and links on the phone address when phone access is on.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::board::HelperBoard;
use crate::gate::remote::RemoteFile;
use crate::index::routes::Reads;
use crate::index::store::BoardList;
use crate::index::ticket::Tk;
use crate::tickets::writer::Tickets;

pub struct BoardSide {
    pub tickets: Arc<Tickets>,
    pub reads: Arc<Reads>,
    /// Summaries read now when the session watcher hasn't reached a session yet (the start-up stock-take).
    pub sessions: Arc<dyn crate::api::SessionInfo>,
    pub root: PathBuf,
    pub port: u16,
    pub remote: RemoteFile,
}

impl HelperBoard for BoardSide {
    fn ticket(&self, slug: &str, id: &str) -> Option<Arc<Tk>> {
        self.tickets.get(slug, id)
    }
    fn list(&self, slug: &str) -> Arc<BoardList> {
        self.tickets.list(slug)
    }
    fn profiles(&self) -> Vec<(String, String)> {
        // `listProfiles()`: by createdAt (localeCompare; ISO times compare the same as text).
        let dd = ckanban_core::DataDir::new(self.root.clone());
        let mut list: Vec<(String, String, String)> = self
            .reads
            .index
            .board_slugs()
            .into_iter()
            .filter_map(|s| {
                let p = dd.profile(&s)?;
                let created = p.record.0.get("createdAt").and_then(Value::as_str).unwrap_or("").to_string();
                Some((created, s.clone(), self.board_name(&s)))
            })
            .collect();
        list.sort_by(|a, b| crate::runs::js::locale_compare(&a.0, &b.0));
        list.into_iter().map(|(_, s, n)| (s, n)).collect()
    }
    fn has_profile(&self, slug: &str) -> bool {
        ckanban_core::DataDir::new(self.root.clone()).profile(slug).is_some()
    }
    fn board_name(&self, slug: &str) -> String {
        match ckanban_core::DataDir::new(self.root.clone()).profile(slug).and_then(|p| p.record.0.get("name").cloned()) {
            Some(Value::String(s)) => s,
            Some(Value::Null) | None => slug.to_string(),
            Some(v) => v.to_string(),
        }
    }
    fn session(&self, session_id: &str) -> Option<Value> {
        self.reads.live.session(session_id).or_else(|| self.sessions.summary_now(session_id))
    }
    fn running(&self, slug: &str, id: &str) -> bool {
        self.reads.live.running(slug, id)
    }
    fn host(&self, slug: &str, id: &str) -> Option<Value> {
        self.reads.live.host(slug, id)
    }
    fn schedule_ids(&self, slug: &str) -> HashSet<String> {
        crate::index::view::schedule_ids(&self.root, slug)
    }
    fn has_checkin(&self, slug: &str) -> bool {
        let dir = self.root.join("profiles").join(slug).join("schedules");
        let Ok(d) = std::fs::read_dir(dir) else { return false };
        d.flatten().filter(|e| e.file_name().to_str().is_some_and(ckanban_core::json_dir::id_json)).any(|e| {
            ckanban_core::datafile::read_json(&e.path()).ok().flatten().is_some_and(|v| crate::runs::js::truthy(v.get("quiet")))
        })
    }
    fn add_comment(&self, slug: &str, id: &str, text: &str) {
        if let Err((_, e)) = self.tickets.store_comment(slug, id, "ai", text, None) {
            eprintln!("helper: can't comment on {slug}/{id}: {e}");
        }
    }
    /// A new one is the old one in today's words (`renew_snooze`): nothing happened on the ticket, so its time stays.
    fn set_snooze(&self, slug: &str, id: &str, to: Option<Value>) {
        if to.is_none() {
            self.tickets.end_snooze(slug, id);
        } else if let Err((_, e)) = self.tickets.update_unseen(slug, id, [("snooze".to_string(), to.unwrap_or_default())].into_iter().collect()) {
            eprintln!("helper: can't keep the snooze of {slug}/{id}: {e}");
        }
    }
    fn base_url(&self) -> String {
        match self.remote.active() {
            Some(r) => crate::gate::request::remote_url(&r.host),
            None => format!("http://localhost:{}", self.port),
        }
    }
}
