//! What ends a snooze before its time: the user acts on the ticket themselves, or it raises something new that is urgent
//! (`helper/watch.rs`). Nothing else does: not a reply, a question, a run or a finished result. How a snooze hides a
//! ticket is `index/attention.rs` (`with_snooze`).

use serde_json::{Map, Value};

use super::writer::Tickets;
use crate::runs::js::truthy;

/// Whether a request of the user's on a ticket (the path after its id) answers it, writes in it or starts it. A move is
/// seen where it is written (`Tickets::update`), since the same request also changes titles and settings.
pub fn acts(method: &str, rest: &[&str]) -> bool {
    matches!(
        (method, rest),
        ("POST", ["chat" | "comments" | "planning-command" | "run-plan" | "handoff" | "fresh-session" | "take-over" | "done-check"])
            | ("POST", ["stall" | "limit" | "merge-into-main" | "land"])
            | ("POST", ["queued", _])
            | ("POST", ["follow-up", "now"])
            | ("POST", ["pr", "send-failures" | "resolve-conflicts" | "merge"])
            | ("POST", ["desk", "resume" | "carry" | "try-now"])
            | ("POST", ["send-cards", _, "send" | "dismiss"])
            | ("POST" | "DELETE", ["key-cards" | "connect-cards", _])
            | (
                "PUT",
                ["automation-cards" | "squad-cards" | "teammate-cards" | "closed-forms" | "schedule-delete-cards" | "helper-rule-cards" | "proposal-cards" | "idea-cards", _]
            )
    )
}

impl Tickets {
    /// Takes the snooze off the ticket. False: it had none.
    pub fn end_snooze(&self, slug: &str, id: &str) -> bool {
        if !self.get(slug, id).is_some_and(|t| truthy(t.get("snooze"))) {
            return false;
        }
        match self.patch(slug, id, Map::from_iter([("snooze".to_string(), Value::Null)])) {
            Ok(_) => true,
            Err((_, e)) => {
                eprintln!("board: {slug}/{id}: couldn't end its snooze: {e}");
                false
            }
        }
    }

    /// The user acted on this ticket. A task's question stands in its main ticket's row, so that one's snooze ends too.
    pub fn end_snooze_by_user(&self, slug: &str, id: &str) -> bool {
        if let Some(t) = self.get(slug, id).filter(|t| t.hidden_tool()) {
            let list = self.list(slug);
            if let Some(main) = crate::index::family::main_of(&list, &t) {
                self.end_snooze(slug, &list.at(main).id);
            }
        }
        self.end_snooze(slug, id)
    }
}

#[cfg(test)]
mod tests {
    use super::acts;

    #[test]
    fn reading_and_settings_are_no_acts() {
        for (m, rest) in [("POST", vec!["chat"]), ("POST", vec!["comments"]), ("PUT", vec!["closed-forms", "f"]), ("POST", vec!["send-cards", "c", "send"]), ("POST", vec!["run-plan"])] {
            assert!(acts(m, &rest), "{m} {rest:?}");
        }
        for (m, rest) in [("POST", vec!["seen"]), ("POST", vec!["snooze"]), ("GET", vec!["comments"]), ("PATCH", vec![]), ("POST", vec!["send-cards", "check"]), ("POST", vec!["send-cards", "c", "report"]), ("POST", vec!["context"])] {
            assert!(!acts(m, &rest), "{m} {rest:?}");
        }
    }
}
