//! A run that ended with status "questions" but asks the user nothing: it waits for someone else (a customer, a later
//! check) and its follow-up comes back to it. Such a run ends as "done", so the card doesn't say "Needs your answer"
//! and nobody is alerted. Any sign of a question keeps "questions": a missed question is worse than an extra alert.

use serde_json::Value;

use super::board::{ActiveRun, RunLoop, ts};
use crate::index::ticket::Tk;
use crate::runs::js;
use crate::runs::result::RunResult;

/// A text that may ask the user something: a question mark, anything in bold (how runs mark what the user must do), or
/// a board tag (tap replies, a form written as text).
fn may_ask(text: &str) -> bool {
    text.contains(['?', '\u{FF1F}', '\u{061F}']) || text.contains("**") || text.contains("<ckanban-")
}

/// A reply without its result line (whose links may hold a question mark).
fn without_result(text: &str) -> String {
    text.split('\n').filter(|l| !l.contains("CKANBAN_RESULT:")).collect::<Vec<_>>().join("\n")
}

/// A board tool that asks the user: a form, a key or connect box, a card to answer, a notification.
fn asks_user(tool: &str) -> bool {
    let name = tool.rsplit("__").next().unwrap_or(tool);
    name.starts_with("propose_") || matches!(name, "ask_questions" | "ask_keys" | "ask_connection" | "browser_ask_sign_in" | "delete_schedule" | "notify_user")
}

fn called_asking_tool(events: &[Value]) -> bool {
    events
        .iter()
        .filter(|e| e.get("type").and_then(Value::as_str) == Some("assistant"))
        .filter_map(|e| e.get("message")?.get("content")?.as_array())
        .flatten()
        .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use") && b.get("name").and_then(Value::as_str).is_some_and(asks_user))
}

impl RunLoop {
    /// `body`: the last reply without its result line and tap replies; `texts`: every reply of this run as written (an
    /// earlier one may have asked, with the last only answering a message that came in meanwhile).
    pub(super) fn only_waits(&self, run: &ActiveRun, t: &Tk, r: &RunResult, body: &str, texts: &[String], events: &[Value]) -> bool {
        let pending = t.get("followUp").is_some_and(|f| js::truthy(Some(f)) && !js::truthy(f.get("missedAt")));
        // A tool ticket asks in its summary; a live plan has its own rule; a shape check and an auto huddle wait on
        // more than this reply.
        let plan = t.is("plan") && t.plan_state() != Some("done");
        if !pending || t.tool || plan || r.shape.is_some() || t.is("autoHuddle") {
            return false;
        }
        if body.is_empty() || may_ask(&r.summary) || texts.iter().any(|x| may_ask(&without_result(x))) || called_asking_tool(events) {
            return false;
        }
        // The question is from an earlier run and the user hasn't answered or skipped it since.
        let (asked, steered) = {
            let st = run.st.lock();
            (st.chat.as_ref().is_some_and(|c| c.asked), st.user_steered)
        };
        if asked && !steered && !crate::index::family::ask_closed(t) {
            return false;
        }
        self.open_form(t).is_empty() && !self.keys_open(t) && !self.card_open(&run.slug, t)
    }

    /// A card in the ticket's chat still waits for the user (`attention::card_waiting`).
    fn card_open(&self, slug: &str, t: &Tk) -> bool {
        let s = ts(t, "sessionId").and_then(|s| self.sessions.summary(s));
        let deletes = s.as_ref().is_some_and(|s| js::truthy(s.get("pendingScheduleDeletes")));
        let schedules = deletes.then(|| crate::index::view::schedule_ids(&self.root, slug));
        crate::index::attention::card_waiting(t, s.as_ref(), schedules.as_ref()).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn signs_of_a_question() {
        for t in ["Is quartz OK?", "可以吗？", "**Reply \"send\" and I'll post it.**", "Drafted.\n<ckanban-replies>[\"ok send\"]</ckanban-replies>"] {
            assert!(may_ask(t), "{t}");
        }
        assert!(!may_ask("We're now waiting for their sizes. I'll check at 17:30."));
        assert!(!may_ask(&without_result("Waiting for the deploy.\nCKANBAN_RESULT: {\"status\":\"questions\",\"prUrl\":\"https://x/1?a=b\"}")));
    }

    #[test]
    fn tools_that_ask_the_user() {
        for t in ["ask_questions", "mcp__ckanban__ask_keys", "mcp__ckanban__propose_huddle", "mcp__ckanban__notify_user", "mcp__browser-work__browser_ask_sign_in"] {
            assert!(asks_user(t), "{t}");
        }
        // `ask_ticket` asks another ticket, not the user.
        for t in ["mcp__ckanban__ask_ticket", "mcp__ckanban__follow_up", "Bash"] {
            assert!(!asks_user(t), "{t}");
        }
        let ev = |name: &str| json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "x" }, { "type": "tool_use", "name": name }] } });
        assert!(called_asking_tool(&[ev("Bash"), ev("mcp__ckanban__propose_delete")]));
        assert!(!called_asking_tool(&[ev("Bash"), json!({ "type": "result" })]));
    }
}
