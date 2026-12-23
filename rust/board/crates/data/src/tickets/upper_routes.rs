//! The ticket routes of crates above this one (the run loop, chat and the chat extras in `ckanban-board-runloop`):
//! which paths they take, so `routes::wanted` and the dispatch in `Writes::answer` stay here, and the traits their
//! handlers fill in, set once at start (`Writes::set_runs`, `Writes::set_chat_extras`).

use std::sync::Arc;

use serde_json::{Map, Value};

use super::routes::{Reply, Req, Writes};
use super::writer::Refusal;

/// The run loop's and chat's answers (`runloop/routes.rs` and `chat/routes.rs` `answer`), filled in by `RunLoop`.
pub trait RunRoutes: Send + Sync {
    fn runloop_answer(self: Arc<Self>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal>;
    fn chat_answer(self: Arc<Self>, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal>;
}

/// The chat extras' answers (`chat/extras.rs`), filled in by `ChatExtras`.
pub trait ExtrasRoutes: Send + Sync {
    fn answer(&self, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal>;
}

/// The paths after `/api/profiles/:p/tickets/:id/` the run loop's routes take (`runloop/routes.rs`).
pub fn runloop_wanted(method: &str, rest: &[&str]) -> bool {
    matches!(
        (method, rest),
        ("POST", ["chat"])
            | ("POST" | "PATCH" | "DELETE", ["queued", _])
            | ("POST", ["link-session" | "branch" | "check-pr" | "follow-up-work"])
            | ("POST", ["pr", "refresh" | "send-failures" | "resolve-conflicts" | "merge"])
            | ("POST", ["ask" | "stop" | "stall" | "limit" | "fresh-session" | "take-over" | "fresh-chat" | "setup"])
            | ("GET", ["setup"])
            | ("POST" | "DELETE", ["follow-up"])
            | ("POST", ["follow-up", "now"])
            | ("POST", ["workflow", _, "stop"])
            | ("GET", ["run-undo"])
            | ("GET", ["run-steps"])
            | ("GET", ["guests" | "guest-options"])
            | ("POST", ["run-steps", "seen"])
            | ("POST", ["run-undo", _, "undo" | "redo"])
            | ("POST", ["done-check"])
            | ("GET" | "POST", ["handoff"])
            | ("GET", ["desk", "options"])
            | ("POST", ["desk", "settings" | "pause" | "resume" | "carry" | "undo" | "wait" | "try-now"])
            | ("POST", ["send-file"])
            | ("POST", ["send-cards"] | ["send-cards", "check"] | ["send-cards", _, "report" | "send" | "undo" | "dismiss" | "restore"])
    )
}

/// The paths after `/api/profiles/:p/tickets/:id/` the chat routes take (`chat/routes.rs`).
pub fn chat_wanted(method: &str, rest: &[&str]) -> bool {
    matches!(
        (method, rest),
        ("GET", ["commands"]) | ("GET" | "POST", ["rewind" | "rewind-undo"]) | ("POST", ["fork" | "planning-command"])
    )
}

/// The paths after `/api/profiles/:p/tickets/:id/` the chat extras take (`chat/extras.rs`).
pub fn chat_extras_wanted(method: &str, rest: &[&str]) -> bool {
    matches!((method, rest), ("GET", ["simplified"]) | ("POST", ["simplify"]) | ("GET" | "POST", ["help" | "context"]))
}

/// `GET /api/profiles/:p/commands`: skills and commands in the board's folder (the `/` picker of new ticket and
/// schedule descriptions).
pub fn board_commands(profile: &Map<String, Value>) -> Reply {
    let path = profile.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    let list = crate::chat::commands::list_commands(&path, std::slice::from_ref(&path));
    Reply::Json(200, Value::Array(list.iter().map(|c| c.view()).collect()))
}
