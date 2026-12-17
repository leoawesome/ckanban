//! Work going on now, for `GET /api/activity` (the Mac menu bar app): each ticket run or chat reply, huddle helper
//! turn and scheduled command registers here while it runs and notes when it last printed something. Kept in
//! memory only, so the route never reads a ticket, chat or log file to tell working from stuck.
//!
//! Each piece of work also names its teammate (`Work::who`), for "Right now" on the teammates' pages
//! (`rust/board/src/teammates/now.rs`): visitors and floating chats are here for that alone and stay off the menu bar.
//!
//! A run that is "working" with no output for `STUCK_MS` (or `TOOL_STUCK_MS` while a command or background task it
//! started is still going) "looks stuck". `CKANBAN_STUCK_MS` shortens both, for tests.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use parking_lot::Mutex;
use serde_json::Value;

/// No output for this long: the run looks stuck.
pub const STUCK_MS: u64 = 10 * 60_000;
/// While a command (a tool call) or a background task is running: tests and builds may be quiet for a while.
pub const TOOL_STUCK_MS: u64 = 30 * 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A ticket's run (work, a follow-up, a scheduled ticket).
    Run,
    /// A ticket's chat reply or Planning chat.
    Chat,
    /// A huddle helper's turn (listed under its host ticket).
    Huddle,
    /// A scheduled command (no Claude, so it never looks stuck).
    Job,
    /// A visitor answering in a ticket's chat.
    Visit,
    /// A reply in a floating chat (no ticket).
    Floating,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Run => "run",
            Kind::Chat => "chat",
            Kind::Huddle => "huddle",
            Kind::Job => "job",
            Kind::Visit => "visit",
            Kind::Floating => "floating",
        }
    }

    /// Whether the menu bar lists it.
    pub fn on_menu_bar(self) -> bool {
        !matches!(self, Kind::Visit | Kind::Floating)
    }
}

pub struct Work {
    pub kind: Kind,
    pub slug: String,
    /// The ticket a click opens; None for a command job with no ticket.
    pub ticket: Option<String>,
    /// A label when there is no ticket to take the title from (a job's name).
    pub label: Option<String>,
    /// The teammate that does it, by its handle when it started.
    pub who: Option<String>,
    /// Where it happens besides the ticket: the meeting's or the floating chat's id.
    pub place: Option<String>,
    pub started_ms: u64,
    last_ms: AtomicU64,
    tool: AtomicBool,
    /// Between turns (a chat kept open for the next message, a huddle helper waiting): not listed.
    idle: AtomicBool,
}

impl Work {
    /// Something came out of the run now.
    pub fn output(&self) {
        self.last_ms.store(now_ms(), Ordering::Relaxed);
    }

    /// One stream event of a Claude run: notes output, whether a command it started is still running, and the turn's
    /// end. Sub-agent events count as output but don't change the command state of the main conversation.
    pub fn event(&self, ev: &Value) {
        self.output();
        let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
        if ty == "result" {
            self.tool.store(false, Ordering::Relaxed);
            self.idle.store(true, Ordering::Relaxed);
            return;
        }
        if ty == "assistant" || ty == "user" || (ty == "system" && ev.get("subtype").and_then(Value::as_str) == Some("init")) {
            self.idle.store(false, Ordering::Relaxed);
        }
        if ev.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return;
        }
        let has = |kind: &str| {
            ev.pointer("/message/content").and_then(Value::as_array).is_some_and(|c| c.iter().any(|b| b.get("type").and_then(Value::as_str) == Some(kind)))
        };
        match ty {
            "assistant" if has("tool_use") => self.tool.store(true, Ordering::Relaxed),
            "assistant" => self.tool.store(false, Ordering::Relaxed),
            "user" if has("tool_result") => self.tool.store(false, Ordering::Relaxed),
            _ => {}
        }
    }

    /// Claude waits for background tasks it started (`on_waiting`): quiet is expected for longer, like a command.
    pub fn waiting_on_tasks(&self, waiting: bool) {
        self.output();
        self.tool.store(waiting, Ordering::Relaxed);
        if waiting {
            self.idle.store(false, Ordering::Relaxed);
        }
    }

    pub fn last_ms(&self) -> u64 {
        self.last_ms.load(Ordering::Relaxed)
    }
    pub fn tool(&self) -> bool {
        self.tool.load(Ordering::Relaxed)
    }
    pub fn idle(&self) -> bool {
        self.idle.load(Ordering::Relaxed)
    }

    /// The quiet time after which this work looks stuck; None: never (a scheduled command).
    pub fn stuck_after(&self) -> Option<u64> {
        if self.kind == Kind::Job {
            return None;
        }
        let (plain, tool) = thresholds();
        Some(if self.tool() { tool } else { plain })
    }
}

/// (no output, command running) thresholds in ms; `CKANBAN_STUCK_MS` sets both (tests).
pub fn thresholds() -> (u64, u64) {
    match std::env::var("CKANBAN_STUCK_MS").ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|&n| n > 0) {
        Some(n) => (n, n),
        None => (STUCK_MS, TOOL_STUCK_MS),
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Every piece of work going on now. A handful of entries at most (one per run), so one lock is fine.
static WORK: Mutex<Option<HashMap<u64, Arc<Work>>>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// While it lives, its work is listed; dropping it (the run's end) takes it off the list.
pub struct Guard {
    key: u64,
    pub work: Arc<Work>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(m) = WORK.lock().as_mut() {
            m.remove(&self.key);
        }
    }
}

/// Lists new work, started now, with nobody named.
pub fn start(kind: Kind, slug: &str, ticket: Option<&str>, label: Option<&str>) -> Guard {
    start_by(kind, slug, ticket, label, None, None)
}

/// Lists new work, started now. `who`: the teammate that does it. `place`: the meeting's or floating chat's id.
pub fn start_by(kind: Kind, slug: &str, ticket: Option<&str>, label: Option<&str>, who: Option<&str>, place: Option<&str>) -> Guard {
    let now = now_ms();
    let work = Arc::new(Work {
        kind,
        slug: slug.to_string(),
        ticket: ticket.filter(|t| !t.is_empty()).map(str::to_string),
        label: label.map(str::to_string),
        who: who.filter(|w| !w.is_empty()).map(str::to_string),
        place: place.map(str::to_string),
        started_ms: now,
        last_ms: AtomicU64::new(now),
        tool: AtomicBool::new(false),
        idle: AtomicBool::new(false),
    });
    let key = NEXT.fetch_add(1, Ordering::Relaxed);
    WORK.lock().get_or_insert_with(HashMap::new).insert(key, work.clone());
    Guard { key, work }
}

/// The work going on now (idle sessions left out), oldest first.
pub fn now() -> Vec<Arc<Work>> {
    let mut v: Vec<Arc<Work>> = WORK.lock().as_ref().map(|m| m.values().filter(|w| !w.idle()).cloned().collect()).unwrap_or_default();
    v.sort_by_key(|w| w.started_ms);
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tracks_commands_turn_end_and_removal() {
        let g = start(Kind::Run, "b-activity-test", Some("t1"), None);
        assert!(now().iter().any(|w| Arc::ptr_eq(w, &g.work)));
        g.work.event(&json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "x" }] } }));
        assert!(g.work.tool());
        // A sub-agent's events don't end the main conversation's command.
        g.work.event(&json!({ "type": "user", "parent_tool_use_id": "x", "message": { "content": [{ "type": "tool_result" }] } }));
        assert!(g.work.tool());
        g.work.event(&json!({ "type": "user", "message": { "content": [{ "type": "tool_result" }] } }));
        assert!(!g.work.tool());
        g.work.event(&json!({ "type": "result" }));
        assert!(g.work.idle());
        assert!(!now().iter().any(|w| Arc::ptr_eq(w, &g.work)));
        g.work.waiting_on_tasks(true);
        assert!(!g.work.idle() && g.work.tool());
        let w = g.work.clone();
        drop(g);
        assert!(!now().iter().any(|x| Arc::ptr_eq(x, &w)));
    }

    #[test]
    fn jobs_never_look_stuck() {
        let g = start(Kind::Job, "b-activity-test", None, Some("backup"));
        assert_eq!(g.work.stuck_after(), None);
        let r = start(Kind::Chat, "b-activity-test", Some("t2"), None);
        assert!(r.work.stuck_after().is_some());
    }
}
