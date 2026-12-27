//! What R6's board steps (ticket copies, merge into main, land, the PR poller and routes, the sweep) need from the
//! board itself. Bun reaches into `Board` and `Store` for these; here they are one trait, so this module builds and is
//! tested before the board exists. The board's write API (R2a) and run loop (R7a) implement it; tests use an
//! in-memory board. Tickets and profiles are their JSON (the ticket file's front matter, `profile.json`).

use futures_util::future::BoxFuture;
use serde_json::{Map, Value};

use crate::api::Failure;

/// One file a task's work changed in the project folder, as the copy back did it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handed {
    pub rel: String,
    /// The project's file right before (None: it wasn't there).
    pub before: Option<super::folder_copy::St>,
    /// The task's version is there now (false: the task deleted or renamed it away).
    pub there: bool,
}

/// A task's work being copied into the project folder, with what the folder looked like before (`BoardOps::hand_in`).
pub trait HandIn: Send {
    /// The files are in. True: the main ticket's chat shows them with an Undo, so no "Copied N files" line is needed.
    /// Blocking.
    fn done(self: Box<Self>, files: &[Handed]) -> bool;
}

pub trait BoardOps: Send + Sync {
    /// `store.getProfile(slug)`.
    fn profile(&self, slug: &str) -> Option<Value>;
    /// `store.listProfiles()`.
    fn profiles(&self) -> Vec<Value>;
    /// `store.saveProfile` and the `profile.updated` event.
    fn save_profile(&self, profile: Value);
    /// `store.getTicket(slug, id)`.
    fn ticket(&self, slug: &str, id: &str) -> Option<Value>;
    /// `store.listTickets(slug)`: the board's current snapshot.
    fn tickets(&self, slug: &str) -> Vec<Value>;
    /// `board.patch`: merges the fields into the ticket file and emits `ticket.updated`; the ticket after it.
    fn patch(&self, slug: &str, id: &str, patch: Map<String, Value>) -> Result<Value, Failure>;
    /// A patch worked out from the ticket as it is now, with no other write in between; an empty one writes nothing.
    /// This default (test boards) reads and writes in two steps; `make` may be called with an older ticket than is saved.
    fn change(&self, slug: &str, id: &str, make: &mut (dyn FnMut(&Value) -> Map<String, Value> + Send)) -> Result<(), Failure> {
        let t = self.ticket(slug, id).ok_or("not found")?;
        let p = make(&t);
        if p.is_empty() { Ok(()) } else { self.patch(slug, id, p).map(|_| ()) }
    }
    /// `board.updateTicket(slug, id, {status})`: a column move with its side effects (Done cleans up the copy...).
    fn move_to(&self, slug: &str, id: &str, status: &str) -> BoxFuture<'_, Result<(), Failure>>;
    /// `store.listComments`.
    fn comments(&self, slug: &str, id: &str) -> Vec<Value>;
    /// `store.addComment(slug, id, author, text)`.
    fn add_comment(&self, slug: &str, id: &str, author: &str, text: &str);
    /// `board.pushEvent`: queue a line for a main ticket's next wake.
    fn push_event(&self, slug: &str, planner_id: &str, line: &str);
    /// `board.emitTicket`: a `ticket.updated` event for the ticket as it is now.
    fn emit_ticket(&self, slug: &str, id: &str);
    /// `board.mainOf`: the first main ticket up the ticket's links (itself included).
    fn main_of(&self, slug: &str, id: &str) -> Option<Value>;
    /// A run, a setup or a copy being made for the ticket right now (the sweep leaves it alone).
    fn busy(&self, slug: &str, id: &str) -> bool;
    /// `board.isRunning`.
    fn is_running(&self, slug: &str, id: &str) -> bool;
    /// Any ticket below this one in its family (a main ticket's tasks and their tasks) runs or waits to start
    /// (`familyWorking` > 0). The ticket itself is not counted: ask `is_running` for that.
    fn family_working(&self, slug: &str, id: &str) -> bool;
    /// Something on the ticket is still open (a question, a follow-up, Tracking only, a huddle, steps, the user's own
    /// move to Review): a merged PR leaves it in Review, whatever its AI said.
    fn holds_review(&self, slug: &str, id: &str) -> bool;
    /// `board.chat(slug, id, text)` from the board itself; the ticket after it.
    fn chat(&self, slug: &str, id: &str, text: &str, peer: bool) -> BoxFuture<'_, Result<Value, Failure>>;
    /// A Claude session file exists for this id (`sessionExists`).
    fn session_exists(&self, session_id: &str) -> bool;
    /// `land_milestone`'s record: the milestone in the feature's status file, `statusAt`, and its comment.
    fn record_milestone(&self, slug: &str, id: &str, summary: &str, landed: &str) -> Result<(), Failure>;
    /// A task's work in `copy` is about to be copied into the board's folder, which has no version history: saves how the
    /// folder looks, so the main ticket can undo it. Dropped without `done`: nothing is kept. Never fails the hand-in
    /// (None, or a `done` that says false, means no undo). Blocking.
    fn hand_in(&self, _slug: &str, _main_id: &str, _tool: &Value, _copy: &std::path::Path) -> Option<Box<dyn HandIn>> {
        None
    }
    /// The package trim's candidates (`trim.rs`): Done tickets that still have a copy and weren't trimmed. The board
    /// answers from its index; this default goes over `tickets`. Blocking: call it on the blocking pool.
    fn trim_candidates(&self, slug: &str) -> Vec<super::trim::Candidate> {
        self.tickets(slug).iter().filter_map(|t| t.as_object().and_then(super::trim::candidate)).collect()
    }
    /// Who recorded these Claude sessions, on every board: tickets (their session, earlier ones, visitors', their
    /// meetings' helpers) and chats (`work_files.rs`). The board answers from its indexes. This default knows none, and
    /// what nobody owns is never removed. Blocking.
    fn session_owners(&self, _sessions: &std::collections::HashSet<String>) -> Vec<super::work_files::SessionOwner> {
        Vec::new()
    }
    /// The tickets of every board with a run, a chat turn or an open huddle right now, Done ones too, each with its
    /// board. The board answers from its index. Blocking.
    fn working(&self) -> Vec<(String, Value)> {
        let slugs = self.profiles().iter().filter_map(|p| s(p, "slug").map(str::to_string)).collect::<Vec<_>>();
        let of = |slug: String| self.tickets(&slug).into_iter().filter(|t| s(t, "id").is_some_and(|id| self.is_running(&slug, id) || self.busy(&slug, id))).map(|t| (slug.clone(), t)).collect::<Vec<_>>();
        slugs.into_iter().flat_map(of).collect()
    }
    /// The tickets that aren't Done. The board answers from its index without copying the Done ones. Blocking.
    fn open_tickets(&self, slug: &str) -> Vec<Value> {
        self.tickets(slug).into_iter().filter(|t| s(t, "status") != Some("done")).collect()
    }
}

/// A string field of a ticket or profile.
pub fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// A non-empty string field (`t.branch && ...`).
pub fn set<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    s(v, key).filter(|x| !x.is_empty())
}

/// JS truthiness of a field.
pub fn truthy(v: &Value, key: &str) -> bool {
    ckanban_core::jsnum::truthy(v.get(key))
}

/// A one-field patch.
pub fn patch1(key: &str, v: Value) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert(key.into(), v);
    m
}

// Tests only, but always compiled: the run loop's tests (a crate above) use it too, and a cargo feature for it would
// make `cargo test` and the quick `cargo build` (scripts/test-server.ts) compile every crate above this one twice.
#[doc(hidden)]
pub mod mem {
    //! An in-memory board for the tests of this module and of the run loop.
    use super::*;
    use parking_lot::Mutex;
    use std::collections::HashMap;

    #[derive(Default)]
    pub struct MemBoard {
        pub profiles: Mutex<Vec<Value>>,
        pub tickets: Mutex<HashMap<(String, String), Value>>,
        pub order: Mutex<Vec<(String, String)>>,
        pub comments: Mutex<Vec<(String, String, String, String)>>,
        pub events: Mutex<Vec<(String, String, String)>>,
        pub chats: Mutex<Vec<(String, String, String, bool)>>,
        pub moves: Mutex<Vec<(String, String, String)>>,
        pub milestones: Mutex<Vec<(String, String, String, String)>>,
        pub running: Mutex<Vec<String>>,
        pub holds: Mutex<Vec<String>>,
        pub sessions: Mutex<Vec<String>>,
        /// Tests of races: the next read of this ticket id waits this long after reading it (once).
        pub slow_read: Mutex<Option<(String, std::time::Duration)>>,
    }

    impl MemBoard {
        pub fn add_profile(&self, p: Value) {
            self.profiles.lock().push(p);
        }
        pub fn add(&self, slug: &str, t: Value) {
            let id = t["id"].as_str().unwrap().to_string();
            self.order.lock().push((slug.into(), id.clone()));
            self.tickets.lock().insert((slug.into(), id), t);
        }
        pub fn get(&self, slug: &str, id: &str) -> Value {
            self.ticket(slug, id).unwrap()
        }
        pub fn comment_texts(&self, id: &str) -> Vec<String> {
            self.comments.lock().iter().filter(|c| c.1 == id).map(|c| c.3.clone()).collect()
        }
    }

    impl BoardOps for MemBoard {
        fn profile(&self, slug: &str) -> Option<Value> {
            self.profiles.lock().iter().find(|p| p["slug"] == slug).cloned()
        }
        fn profiles(&self) -> Vec<Value> {
            self.profiles.lock().clone()
        }
        fn save_profile(&self, profile: Value) {
            let mut ps = self.profiles.lock();
            if let Some(p) = ps.iter_mut().find(|p| p["slug"] == profile["slug"]) {
                *p = profile;
            }
        }
        fn ticket(&self, slug: &str, id: &str) -> Option<Value> {
            let t = self.tickets.lock().get(&(slug.to_string(), id.to_string())).cloned();
            let slow = {
                let mut w = self.slow_read.lock();
                if w.as_ref().is_some_and(|(i, _)| i == id) { w.take() } else { None }
            };
            if let Some((_, d)) = slow {
                std::thread::sleep(d);
            }
            t
        }
        fn tickets(&self, slug: &str) -> Vec<Value> {
            let order = self.order.lock().clone();
            order.iter().filter(|(s, _)| s == slug).filter_map(|(s, i)| self.ticket(s, i)).collect()
        }
        fn patch(&self, slug: &str, id: &str, patch: Map<String, Value>) -> Result<Value, Failure> {
            let mut ts = self.tickets.lock();
            let t = ts.get_mut(&(slug.to_string(), id.to_string())).ok_or("not found")?;
            for (k, v) in patch {
                t[k] = v;
            }
            Ok(t.clone())
        }
        fn move_to(&self, slug: &str, id: &str, status: &str) -> BoxFuture<'_, Result<(), Failure>> {
            self.moves.lock().push((slug.into(), id.into(), status.into()));
            let r = self.patch(slug, id, patch1("status", Value::from(status))).map(|_| ());
            Box::pin(async move { r })
        }
        fn comments(&self, _slug: &str, id: &str) -> Vec<Value> {
            self.comments.lock().iter().filter(|c| c.1 == id).map(|c| serde_json::json!({ "author": c.2, "text": c.3 })).collect()
        }
        fn add_comment(&self, slug: &str, id: &str, author: &str, text: &str) {
            self.comments.lock().push((slug.into(), id.into(), author.into(), text.into()));
        }
        fn push_event(&self, slug: &str, planner_id: &str, line: &str) {
            self.events.lock().push((slug.into(), planner_id.into(), line.into()));
        }
        fn emit_ticket(&self, _: &str, _: &str) {}
        fn main_of(&self, slug: &str, id: &str) -> Option<Value> {
            let mut cur = self.ticket(slug, id);
            let mut seen = Vec::new();
            while let Some(t) = cur {
                let tid = t["id"].as_str().unwrap_or_default().to_string();
                if seen.contains(&tid) {
                    return None;
                }
                seen.push(tid);
                if truthy(&t, "main") {
                    return Some(t);
                }
                cur = s(&t, "parentId").and_then(|p| self.ticket(slug, p));
            }
            None
        }
        fn busy(&self, _: &str, id: &str) -> bool {
            self.running.lock().iter().any(|r| r == id)
        }
        fn is_running(&self, _: &str, id: &str) -> bool {
            self.running.lock().iter().any(|r| r == id)
        }
        fn family_working(&self, slug: &str, id: &str) -> bool {
            // Every ticket whose parent chain reaches id (small test boards only).
            let all = self.tickets(slug);
            let below = |t: &Value| {
                let mut cur = s(t, "parentId").map(str::to_string);
                let mut hops = 0;
                while let Some(p) = cur {
                    if p == id {
                        return true;
                    }
                    hops += 1;
                    if hops > 50 {
                        return false;
                    }
                    cur = all.iter().find(|x| s(x, "id") == Some(p.as_str())).and_then(|x| s(x, "parentId").map(str::to_string));
                }
                false
            };
            all.iter().filter(|t| below(t)).any(|t| {
                let tid = s(t, "id").unwrap_or_default();
                self.is_running(slug, tid) || matches!(s(t, "status"), Some("ready" | "in_progress"))
            })
        }
        fn holds_review(&self, _: &str, id: &str) -> bool {
            self.holds.lock().iter().any(|r| r == id)
        }
        fn chat(&self, slug: &str, id: &str, text: &str, peer: bool) -> BoxFuture<'_, Result<Value, Failure>> {
            self.chats.lock().push((slug.into(), id.into(), text.into(), peer));
            let t = self.ticket(slug, id).ok_or_else(|| "not found".to_string());
            Box::pin(async move { t })
        }
        fn session_owners(&self, sessions: &std::collections::HashSet<String>) -> Vec<crate::git::work_files::SessionOwner> {
            let order = self.order.lock().clone();
            let of = |(slug, id): (String, String)| {
                let t = self.tickets.lock().get(&(slug.clone(), id.clone())).cloned().unwrap_or_default();
                let earlier = t["earlierSessions"].as_array().cloned().unwrap_or_default();
                let all: Vec<String> = [&t].into_iter().chain(&earlier).filter_map(|x| x["sessionId"].as_str()).filter(|x| sessions.contains(*x)).map(str::to_string).collect();
                let done_at = t.as_object().and_then(crate::git::work_files::done_since);
                all.into_iter().map(move |session| crate::git::work_files::SessionOwner { session, slug: slug.clone(), ticket: (!truthy(&t, "chat")).then(|| id.clone()), done_at })
            };
            order.into_iter().flat_map(of).collect()
        }
        fn session_exists(&self, session_id: &str) -> bool {
            self.sessions.lock().iter().any(|s| s == session_id)
        }
        fn record_milestone(&self, slug: &str, id: &str, summary: &str, landed: &str) -> Result<(), Failure> {
            self.milestones.lock().push((slug.into(), id.into(), summary.into(), landed.into()));
            self.add_comment(slug, id, "ai", &format!("Milestone landed: {summary} ({landed})."));
            Ok(())
        }
    }
}
