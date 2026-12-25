//! Who wrote a message to a teammate, said by whoever sends it and kept on its line in the run log as `by` (with `typed`,
//! the user's own words, when the message holds other words too). The AI never sees it. Dreaming counts a message as
//! the user's by this mark only, so a sender that says nothing is `unknown` and never taken for the user.
//! Contract: `contracts/data-files.md`, the run log. A meeting's message has its own mark for this (`source`).

use serde_json::{Map, Value, json};

use super::rules;
use crate::runs::js;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum By {
    /// The user, in a text box.
    User,
    /// The user's answers to a form: picks, and what they typed into it.
    Form,
    /// The user pressed a button, a ready reply or a saved snippet; the words are the board's, an AI's or saved ones.
    Button,
    /// The board itself: a limit's reset, a restart, a hand-over, a follow-up, a status check, a run's instructions.
    Board,
    /// Another ticket's teammate.
    Ticket,
    /// Another AI: a quick chat, a remote agent, a session outside the board.
    Ai,
    /// A new item an automation copied from another service.
    Automation,
    /// It waited in a queue an older board wrote, which didn't keep this: its line gets no mark, like the lines before it.
    Old,
    #[default]
    Unknown,
}

impl By {
    fn name(self) -> Option<&'static str> {
        Some(match self {
            By::User => "user",
            By::Form => "form",
            By::Button => "button",
            By::Board => "board",
            By::Ticket => "ticket",
            By::Ai => "ai",
            By::Automation => "automation",
            By::Unknown => "unknown",
            By::Old => return None,
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Writer {
    pub by: By,
    /// Only the words the user typed, when the message holds others too.
    pub typed: Option<String>,
}

impl From<By> for Writer {
    fn from(by: By) -> Self {
        Writer { by, typed: None }
    }
}

impl Writer {
    /// Written on a queued message or a log line.
    pub fn mark(&self, m: &mut Map<String, Value>) {
        let Some(by) = self.by.name() else { return };
        m.insert("by".into(), by.into());
        if let Some(t) = &self.typed {
            m.insert("typed".into(), Value::String(t.clone()));
        }
    }

    /// The words of the message or stub `m` were changed to `text` by this writer. When the user changed one the page had
    /// put together, their own words in it stay the only ones that count.
    pub fn changed(mut self, m: &mut Map<String, Value>, text: &str) {
        if self == By::User.into() {
            self.typed = Writer::of(m).typed.filter(|own| text.contains(own.as_str()));
        }
        m.shift_remove("by");
        m.shift_remove("typed");
        self.mark(m);
    }

    /// As `mark` wrote it.
    pub fn of(m: &Map<String, Value>) -> Writer {
        let by = match m.get("by") {
            None => By::Old,
            Some(v) => [By::User, By::Form, By::Button, By::Board, By::Ticket, By::Ai, By::Automation].into_iter().find(|b| b.name() == v.as_str()).unwrap_or_default(),
        };
        Writer { by, typed: m.get("typed").and_then(Value::as_str).map(str::to_string) }
    }

    /// The board's own page sent `text` for the user. `typed`: false for a button's or a ready reply's words. `own`: the
    /// words the user typed in a message the page put together (comments on a page or on changes, an edited ready reply).
    pub fn of_page(text: &str, body: &Map<String, Value>, snippets: &[Value]) -> Writer {
        if text.starts_with(rules::ANSWER_PREFIX) {
            return By::Form.into();
        }
        if let Some(own) = body.get("own").and_then(Value::as_str).map(js::trim).filter(|o| !o.is_empty()) {
            return Writer { by: By::User, typed: (own != js::trim(text)).then(|| own.to_string()) };
        }
        if body.get("typed") != Some(&Value::Bool(true)) {
            return By::Button.into();
        }
        match without_snippets(text, snippets) {
            None => By::User.into(),
            Some(own) if own.is_empty() => By::Button.into(),
            Some(own) => Writer { by: By::User, typed: Some(own) },
        }
    }

    /// Several messages sent as one: the user's own words among them still count.
    pub fn join(list: &[(String, Writer)]) -> Writer {
        match list {
            [] => Writer::default(),
            [(_, w)] => w.clone(),
            _ if list.iter().all(|(_, w)| *w == By::User.into()) => By::User.into(),
            _ if list.iter().any(|(_, w)| w.by == By::Old) => By::Old.into(),
            _ => {
                let own: Vec<&str> = list.iter().filter(|(_, w)| w.by == By::User).map(|(t, w)| w.typed.as_deref().unwrap_or(t)).collect();
                if own.is_empty() { By::Board.into() } else { Writer { by: By::User, typed: Some(own.join("\n\n")) } }
            }
        }
    }
}

/// A message without the saved snippets in it; None when it holds none. A short snippet counts only as the whole
/// message: inside a longer one its few words may as well be typed.
pub fn without_snippets(text: &str, snippets: &[Value]) -> Option<String> {
    const SHORT: usize = 20;
    let whole = js::trim(text);
    let mut left = whole.to_string();
    for s in snippets.iter().filter_map(|s| s.get("text")?.as_str()).map(js::trim).filter(|s| !s.is_empty()) {
        if left == s {
            left.clear();
        } else if s.chars().count() >= SHORT {
            left = left.replace(s, "");
        }
    }
    (left != whole).then(|| js::trim(&left).to_string())
}

/// The messages one AI process was given and hasn't read yet, with who wrote each: it says each back when it reads it, and
/// that is the line in the run log.
#[derive(Default, Debug)]
pub struct Sent {
    prompt: Option<Writer>,
    steered: Vec<(String, Writer)>,
}

impl Sent {
    /// A new process starts with a prompt; what an earlier one never read is sent again.
    pub fn start(&mut self, w: Writer) {
        *self = Sent { prompt: Some(w), steered: Vec::new() };
    }
    /// Before the text goes out, so its echo always finds it.
    pub fn steer(&mut self, text: &str, w: Writer) {
        self.steered.push((text.to_string(), w));
    }
    pub fn not_sent(&mut self, text: &str) {
        if let Some(i) = self.steered.iter().rposition(|(t, _)| t == text) {
            self.steered.remove(i);
        }
    }
    /// Who wrote the message this event says back; None when it is no message the board sent.
    pub fn read(&mut self, ev: &Value) -> Option<Writer> {
        let text = rules::replay_text(ev)?;
        match self.steered.iter().position(|(t, _)| *t == text) {
            Some(i) => Some(self.steered.remove(i).1),
            None => self.prompt.take(),
        }
    }
}

/// One line of a run log. Every message in it says who wrote it: `unknown` when nobody did.
pub fn line(run: Value, at: &str, ev: &Value, by: Option<Writer>) -> Value {
    let mut l = json!({ "run": run, "at": at, "event": ev });
    let message = ev.get("type").and_then(Value::as_str) == Some("user")
        && !ev.pointer("/message/content").and_then(Value::as_array).is_some_and(|a| a.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")));
    if message && let Some(m) = l.as_object_mut() {
        by.unwrap_or_default().mark(m);
    }
    l
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(t: &str) -> Value {
        json!({ "type": "user", "isReplay": true, "message": { "role": "user", "content": [{ "type": "text", "text": t }] } })
    }
    fn by(l: &Value) -> &str {
        l["by"].as_str().unwrap_or("none")
    }

    #[test]
    fn a_line_says_who_wrote_it() {
        let mut s = Sent::default();
        s.start(By::Board.into());
        s.steer("Shorter", By::User.into());
        s.steer("lost", By::User.into());
        s.not_sent("lost");
        let mut write = |ev: &Value| {
            let w = s.read(ev);
            line(1.into(), "t", ev, w)
        };
        assert_eq!(by(&write(&said("Shorter"))), "user");
        assert_eq!(by(&write(&said("continue"))), "board");
        // Nobody said they sent it: a new sender, or words the AI's own program added.
        assert_eq!(by(&write(&said("lost"))), "unknown");
        assert_eq!(by(&write(&json!({ "type": "user", "isSynthetic": true, "message": { "content": "a skill" } }))), "unknown");
        // Only messages have a writer.
        let tool = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": "ok" }] } });
        assert_eq!((by(&write(&tool)), by(&write(&json!({ "type": "assistant" })))), ("none", "none"));
    }

    #[test]
    fn the_page_says_what_was_typed() {
        let snips = [json!({ "text": "Go!" }), json!({ "text": "Check it on the phone and on the Mac." })];
        let w = |t: &str, b: Value| Writer::of_page(t, b.as_object().unwrap(), &snips);
        let part = |t: &str| Writer { by: By::User, typed: Some(t.into()) };
        assert_eq!(w("Make it blue", json!({ "typed": true })), By::User.into());
        assert_eq!(w("Try again", json!({ "typed": false })), By::Button.into());
        assert_eq!(w("Make it blue", json!({})), By::Button.into(), "not said: not typed");
        assert_eq!(w("My answers:\n- a", json!({ "typed": false })), By::Form.into());
        assert_eq!(w("Go!", json!({ "typed": true })), By::Button.into());
        assert_eq!(w("Go! Now", json!({ "typed": true })), By::User.into());
        assert_eq!(w("Make it blue. Check it on the phone and on the Mac.", json!({ "typed": true })), part("Make it blue."));
        assert_eq!(w("1. On `a.html`: too big", json!({ "typed": false, "own": "too big" })), part("too big"));
        assert_eq!(w("Ship it today", json!({ "typed": false, "own": "Ship it today" })), By::User.into());
    }

    #[test]
    fn messages_joined_keep_the_users_words() {
        let l = |v: &[(&str, By)]| Writer::join(&v.iter().map(|(t, b)| (t.to_string(), (*b).into())).collect::<Vec<_>>());
        assert_eq!(l(&[("a", By::User), ("b", By::User)]), By::User.into());
        assert_eq!(l(&[("go on", By::Board), ("use blue", By::User)]), Writer { by: By::User, typed: Some("use blue".into()) });
        assert_eq!(l(&[("go on", By::Board), ("x", By::Button)]), By::Board.into());
        assert_eq!(l(&[]), Writer::default());
    }

    #[test]
    fn a_queued_message_keeps_its_writer() {
        let mut m = Map::new();
        let w = Writer { by: By::User, typed: Some("x".into()) };
        w.mark(&mut m);
        assert_eq!(Writer::of(&m), w);
        // A queue from before this was kept, and a mark nobody knows.
        assert_eq!((Writer::of(&Map::new()).by, Writer::of(json!({ "by": "new" }).as_object().unwrap()).by), (By::Old, By::Unknown));
    }
}
