//! The run loop's own shapes (`ActiveRun["chat"]`, `ChatOptions` in `src/board/board-types.ts`). Queued messages
//! and tickets stay JSON maps with Bun's field names (`QueuedMessage`, `Ticket`), so their files keep Bun's bytes.

use serde_json::{Map, Value, json};

use super::writer::{By, Writer};

/// `ActiveRun["chat"]`: set for runs started from the ticket chat (not the Ready queue).
///
/// raw: `text` is the full prompt (planner wakes); return_to: the column such a run goes back to; quiet: a reply to
/// another ticket's Claude (the card, outcome and run count stay); from: the column (status, outcome) the card was in
/// when the message was sent; user: it answers a message the user typed in this ticket's chat.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Chat {
    pub text: String,
    /// "refine" (Backlog/Planning: no file edits) or "act".
    pub mode: String,
    pub raw: bool,
    pub return_to: Option<String>,
    pub quiet: bool,
    /// (status, outcome) where the card was; outcome as the ticket holds it (null when none).
    pub from: Option<(String, Value)>,
    pub user: bool,
    /// "prompt" or "local": the text is a slash command.
    pub slash: Option<String>,
    pub host_wake: bool,
    pub follow_up: bool,
    pub nudge: bool,
    /// The first message read after a rest at a usage limit: the run is told to carry the cut-off work on too.
    pub after_limit: bool,
    /// The board sent this text to carry the ticket on ("continue", a hand-over, a connected service). Whether the user
    /// asked for what it does is what the run before it says (`tickets::from_link::asked`), not `user`.
    pub carries_on: bool,
    /// The board (not the user) sent this message while the ticket's last run still waited for the user's answer.
    pub asked: bool,
    /// Who wrote `text`, for its line in the run log.
    pub writer: Writer,
}

impl Chat {
    pub fn refine(&self) -> bool {
        self.mode == "refine"
    }
    pub fn act(&self) -> bool {
        self.mode == "act"
    }

    /// As Bun's object would print (only the keys it sets), for fixtures and logs.
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("text".into(), Value::String(self.text.clone()));
        m.insert("mode".into(), Value::String(self.mode.clone()));
        if self.raw {
            m.insert("raw".into(), Value::Bool(true));
        }
        if let Some(r) = &self.return_to {
            m.insert("returnTo".into(), Value::String(r.clone()));
        }
        if self.quiet {
            m.insert("quiet".into(), Value::Bool(true));
        }
        if let Some((s, o)) = &self.from {
            m.insert("from".into(), json!({ "status": s, "outcome": o }));
        }
        if self.user {
            m.insert("user".into(), Value::Bool(true));
        }
        if let Some(s) = &self.slash {
            m.insert("slash".into(), Value::String(s.clone()));
        }
        if self.host_wake {
            m.insert("hostWake".into(), Value::Bool(true));
        }
        if self.follow_up {
            m.insert("followUp".into(), Value::Bool(true));
        }
        if self.nudge {
            m.insert("nudge".into(), Value::Bool(true));
        }
        if self.after_limit {
            m.insert("afterLimit".into(), Value::Bool(true));
        }
        Value::Object(m)
    }
}

/// `ChatOptions` of `Board.chat`.
#[derive(Clone, Default)]
pub struct ChatOptions {
    /// Who wrote the message. A sender whose other options don't tell (`wrote`) says it here; one that says nothing is
    /// `unknown` in the run log, never the user.
    pub writer: Writer,
    /// Checked right before the message is queued: false refuses it (`StillRefused`) and nothing is queued.
    pub still: Option<std::sync::Arc<dyn Fn() -> bool + Send + Sync>>,
    pub peer: bool,
    pub from_planner: bool,
    /// A teammate's reply on the Chat page passes on what the user asked there (`from_planner` is set too): a Backlog
    /// ticket moves to Planning, as when the user writes in it. It counts as the user's for nothing else, so it isn't
    /// kept with a queued message.
    pub chat_page: bool,
    /// Sent by another ticket's Claude: `{ticketId, title}`.
    pub from: Option<Value>,
    pub slash: Option<String>,
    pub host_wake: bool,
    pub follow_up: bool,
    /// "Send in a fresh chat".
    pub fresh: bool,
    /// "Send anyway" on an old chat: keep the chat as it is (no automatic fresh chat for this message).
    pub keep: bool,
    /// Start a new run for it rather than steering one already going.
    pub next_run: bool,
    /// A later item of an automation's thread: `{loopId, name}`.
    pub automation: Option<Value>,
    /// From a Claude session outside the board: `{host}`. Only the chat page reads it (queued label); Claude gets
    /// the message as the user's.
    pub outside: Option<Value>,
    /// The id its queued message gets (a fresh one when None): the route's outside-session mark names it before
    /// the message is sent, and Send keeps a re-sent message's id.
    pub msg_id: Option<String>,
    /// A Connect box's or key box's "carry on" message: Claude reads it, the chat never shows it (`boardResume`).
    pub board_resume: bool,
    /// The rest at a usage limit ends with this message (the reset, try now, someone else carries on): it is never
    /// kept for later (`resting.rs`).
    pub wake: bool,
    /// Explicit desk Resume continues one ticket, without restarting its family.
    pub ticket_resume: bool,
    /// The first message read after a rest (`Chat::after_limit`).
    pub after_limit: bool,
    /// The board's own words, not a message that waited (`Chat::carries_on`; kept in the queue as `carriesOn`).
    pub carries_on: bool,
    /// Sent by the ticket's own main ticket while this questions form (its id) was open: it answers for the user, so the
    /// form closes when the message is read (kept in the queue as `closesForm`).
    pub closes_form: Option<String>,
}

impl ChatOptions {
    /// Not the user's own typing: a peer, a planner, a host wake or a follow-up.
    pub fn from_user(&self) -> bool {
        !self.peer && !self.from_planner && !self.host_wake && !self.follow_up && self.automation.is_none()
    }

    /// Who wrote it, as said or as the other options tell.
    pub fn wrote(&self) -> Writer {
        if self.writer != Writer::default() {
            return self.writer.clone();
        }
        if self.automation.is_some() {
            By::Automation.into()
        } else if self.from.is_some() {
            By::Ticket.into()
        } else if self.peer || self.host_wake || self.follow_up || self.board_resume || self.carries_on {
            By::Board.into()
        } else {
            Writer::default()
        }
    }

    /// `flags(o)`: the queued-message fields these options set, in Bun's key order.
    pub fn flags(&self) -> Map<String, Value> {
        let mut m = Map::new();
        if let Some(a) = &self.automation {
            m.insert("automation".into(), a.clone());
        }
        if self.next_run {
            m.insert("nextRun".into(), Value::Bool(true));
        }
        if let Some(f) = &self.from {
            m.insert("from".into(), f.clone());
        }
        if let Some(o) = &self.outside {
            m.insert("outside".into(), o.clone());
        }
        if self.peer {
            m.insert("peer".into(), Value::Bool(true));
        }
        if self.from_planner {
            m.insert("fromPlanner".into(), Value::Bool(true));
        }
        if let Some(s) = &self.slash {
            m.insert("slash".into(), Value::String(s.clone()));
        }
        if self.host_wake {
            m.insert("hostWake".into(), Value::Bool(true));
        }
        if self.follow_up {
            m.insert("followUp".into(), Value::Bool(true));
        }
        if self.board_resume {
            m.insert("boardResume".into(), Value::Bool(true));
        }
        if self.after_limit {
            m.insert("afterLimit".into(), Value::Bool(true));
        }
        if self.carries_on {
            m.insert("carriesOn".into(), Value::Bool(true));
        }
        if let Some(f) = &self.closes_form {
            m.insert("closesForm".into(), Value::String(f.clone()));
        }
        self.wrote().mark(&mut m);
        m
    }

    /// The options a queued message was sent with (`sendQueued`).
    pub fn of_message(m: &Map<String, Value>) -> ChatOptions {
        let b = |k: &str| m.get(k).and_then(Value::as_bool).unwrap_or(false);
        let o = |k: &str| m.get(k).filter(|v| v.is_object()).cloned();
        ChatOptions {
            writer: Writer::of(m),
            peer: b("peer"),
            from_planner: b("fromPlanner"),
            from: o("from"),
            automation: o("automation"),
            outside: o("outside"),
            slash: m.get("slash").and_then(Value::as_str).map(str::to_string),
            host_wake: b("hostWake"),
            follow_up: b("followUp"),
            next_run: b("nextRun"),
            keep: b("keep"),
            board_resume: b("boardResume"),
            after_limit: b("afterLimit"),
            carries_on: b("carriesOn"),
            closes_form: m.get("closesForm").and_then(Value::as_str).map(str::to_string),
            ..Default::default()
        }
    }
}

/// A queued message's text and flags, as `chatFor` reads them.
pub fn msg_flags(m: &Map<String, Value>) -> (bool, bool, Option<String>, bool, bool) {
    let b = |k: &str| m.get(k).and_then(Value::as_bool).unwrap_or(false);
    (b("peer"), b("fromPlanner"), m.get("slash").and_then(Value::as_str).map(str::to_string), b("hostWake"), b("followUp"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every kind of message says who wrote it, also after it waited in the queue; one that says nothing is nobody's.
    #[test]
    fn a_message_says_who_wrote_it() {
        let d = ChatOptions::default;
        let by = |o: ChatOptions| {
            let m = o.flags();
            assert_eq!(ChatOptions::of_message(&m).wrote(), o.wrote());
            assert_eq!(super::super::rules::chat_for(&Map::new(), &m).writer, o.wrote());
            m["by"].as_str().unwrap().to_string()
        };
        assert_eq!(by(d()), "unknown");
        // "continue" after a usage limit, by itself or by the button, and a hand-over.
        assert_eq!(by(ChatOptions { carries_on: true, wake: true, ..d() }), "board");
        for o in [ChatOptions { host_wake: true, ..d() }, ChatOptions { follow_up: true, ..d() }, ChatOptions { peer: true, ..d() }, ChatOptions { board_resume: true, ..d() }] {
            assert_eq!(by(o), "board");
        }
        assert_eq!(by(ChatOptions { from_planner: true, from: Some(json!({ "ticketId": "t_1", "title": "T" })), ..d() }), "ticket");
        assert_eq!(by(ChatOptions { from_planner: true, automation: Some(json!({ "loopId": "l" })), ..d() }), "automation");
        // The user's own message that waited for the reset is still theirs.
        assert_eq!(by(ChatOptions { writer: By::User.into(), after_limit: true, wake: true, ..d() }), "user");
    }
}
