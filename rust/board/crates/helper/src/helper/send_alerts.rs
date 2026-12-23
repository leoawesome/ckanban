//! Alerts about messages that wait for the user's Send (`tickets::send_cards`): one per message, with its whole text
//! and, on a phone that can, Send and Edit (`web/public/sw.js`). And the short "Sent" one after a Send from an alert.
//!
//! An alert names the card's version, so one that is out of date sends nothing: the board answers what happened to the
//! message and the alert says so.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::channels::send_all;
use super::core::{HelperCore, OutBody};
use super::messages::NewMessage;
use super::notify_settings::send_from_alerts;
use super::waits::{Rec, ro, rs, send_cards_of};
use crate::index::text::clip;
use crate::tickets::files::encode_uri_component as enc;
use crate::tickets::send_cards::{alert_key, asks, cards, to_where};

/// The longest text a phone shows whole in an alert: characters, and lines of about `LINE` characters. A longer one
/// has no Send there: its tap opens the ticket.
const WHOLE: usize = 280;
const LINES: usize = 8;
const LINE: usize = 38;
/// What a longer text is cut to (a push carries about 4 KB).
const CUT: usize = 700;
/// More new messages than this at once come as one alert.
const APART: usize = 3;

type Card = Map<String, Value>;

/// A message the user sent from an alert went out.
#[derive(Clone, Debug, PartialEq)]
pub struct WentOut {
    pub board: String,
    pub ticket: String,
    pub card: Card,
}

fn st<'a>(c: &'a Card, k: &str) -> &'a str {
    c.get(k).and_then(Value::as_str).unwrap_or("")
}

/// "With cabinet-plan.pdf and photo.jpg"; "" without attachments.
fn with_files(c: &Card) -> String {
    let names: Vec<String> = c.get("files").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(|f| f.rsplit('/').next().unwrap_or(f).to_string()).collect();
    match names.as_slice() {
        [] => String::new(),
        [one] => format!("With {one}"),
        [rest @ .., last] => format!("With {} and {last}", rest.join(", ")),
    }
}

/// What the alert shows below its title, and whether that is all of it.
fn body_of(c: &Card) -> (String, bool) {
    let files = with_files(c);
    let text = st(c, "text");
    let full = [text, &files].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n");
    let lines: usize = full.split('\n').map(|l| l.chars().count().div_ceil(LINE).max(1)).sum();
    if full.chars().count() <= WHOLE && lines <= LINES {
        return (full, true);
    }
    (clip(&full, CUT), false)
}

fn title_of(c: &Card) -> String {
    if st(c, "state") == "failed" { format!("Not sent to {}", to_where(c)) } else { format!("Send to {}?", to_where(c)) }
}

/// The question of the wait: the one message, or how many (`label`).
pub fn question(t: &Map<String, Value>, label: &str) -> String {
    match cards(t).into_iter().filter(|c| asks(c)).collect::<Vec<_>>().as_slice() {
        [one] => format!("{}\n\n{}", title_of(one), body_of(one).0),
        _ => label.to_string(),
    }
}

/// Keeps which messages were sent from an alert and when one of them went out.
pub fn follow(board: &str, ticket: &str, t: &Map<String, Value>, from_alert: &mut HashSet<String>, went_out: &mut Vec<WentOut>) {
    for c in cards(t) {
        let key = format!("{board}/{ticket}/{}", st(c, "id"));
        match st(c, "state") {
            "counting" | "approved" if st(c, "via") == "alert" => {
                from_alert.insert(key);
            }
            "sent" => {
                if from_alert.remove(&key) {
                    went_out.push(WentOut { board: board.into(), ticket: ticket.into(), card: c.clone() });
                }
            }
            _ => {
                from_alert.remove(&key);
            }
        }
    }
}

impl HelperCore {
    /// Tells the user about the waiting messages of `rec` they weren't told about yet.
    pub(super) async fn send_message_alerts(&self, rec: &Rec, settings: &Value) {
        let (board, ticket, key) = (rs(rec, "board"), rs(rec, "ticketId"), rs(rec, "key").to_string());
        let told: HashSet<String> = {
            let mut st = self.lock();
            // Checked and told under one lock, as `send_direct` does.
            if st.waits.get(&key).is_none_or(|r| ro(r, "toldAt").is_some()) {
                return;
            }
            let told = st
                .waits
                .all()
                .filter(|r| rs(r, "board") == board && rs(r, "ticketId") == ticket && ro(r, "toldAt").is_some())
                .filter_map(|r| send_cards_of(rs(r, "key")).map(|l| l.into_iter().map(str::to_string).collect::<Vec<_>>()))
                .flatten()
                .collect();
            st.waits.mark_told(std::slice::from_ref(&key), "direct", None);
            told
        };
        let Some(t) = self.board.ticket(board, ticket) else { return };
        let new: Vec<Card> = cards(&t.json).into_iter().filter(|c| asks(c) && !told.contains(&alert_key(c))).cloned().collect();
        let board_name = self.board.board_name(board);
        let url = self.link(board, Some(ticket));
        let item = self.item(rec);
        let notify = |label: &str| json!({ "board": board, "boardName": board_name, "ticketId": ticket, "title": t.title, "kind": "questions", "label": label, "url": url });
        if new.len() > APART {
            let label = format!("Send {} messages?", new.len());
            let to = new.iter().map(to_where).collect::<Vec<_>>().join(", ");
            let text = format!("{} ({board_name})\n\n{label} {to}.", t.title);
            let mut m = NewMessage::new("direct", clip(&format!("{label} {}", t.title), 240), text.clone());
            m.items = vec![item];
            let out = OutBody::new("direct", &t.title, &label, &text, Some(url.clone())).with("notify", notify(&label));
            let (msg, _) = self.send(m, out, None).await;
            self.lock().waits.update(&key, vec![("messageId", msg.get("id").cloned().unwrap_or(Value::Null))]);
            return;
        }
        for c in &new {
            let (title, (body, whole)) = (title_of(c), body_of(c));
            let why = st(c, "error");
            let body = if why.is_empty() { body } else { format!("{why}\n\n{body}") };
            let text = format!("{title}\n\n{}\n\n{} ({board_name})", if whole { body.clone() } else { format!("{}\n\n{}", st(c, "text"), with_files(c)) }, t.title);
            let mut m = NewMessage::new("direct", clip(&format!("{title} {}", st(c, "text")), 240), text.clone());
            let mut it = item.clone();
            it["question"] = title.clone().into();
            m.items = vec![it];
            let id = st(c, "id");
            // Send on the alert only where all of it can be read there; a failed one is tried again from the ticket.
            let buttons = whole && why.is_empty() && send_from_alerts(settings);
            let send = json!({ "board": board, "ticketId": ticket, "id": id, "version": c.get("version"), "to": st(c, "to"), "where": st(c, "where"), "buttons": buttons });
            let out = OutBody::new("direct", &title, &body, &text, Some(url.clone()))
                .with("notify", notify(&title))
                .with("tag", format!("send/{board}/{ticket}/{id}"))
                .with("send", send);
            let (msg, _) = self.send(m, out, None).await;
            self.lock().waits.update(&key, vec![("messageId", msg.get("id").cloned().unwrap_or(Value::Null))]);
        }
    }

    /// "Sent to Mei Ling", in place of the alert it was sent from. Only on phones; the ticket's card says it everywhere
    /// else, so it isn't kept as a message.
    pub async fn tell_sent(&self, w: WentOut) {
        let id = st(&w.card, "id");
        let at = st(&w.card, "sentAt");
        let differs = w.card.contains_key("sentText");
        let wher = [st(&w.card, "where").to_string(), super::text::clock_time(at)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
        let body = if differs { format!("{wher}. Not the exact text you approved: open the ticket to compare.") } else { wher };
        let out = json!({
            "level": "direct", "title": format!("Sent to {}", st(&w.card, "to")), "body": body, "text": body,
            "url": format!("{}/#/{}/{}", self.board.base_url(), enc(&w.board), enc(&w.ticket)), "tag": format!("send/{}/{}/{id}", w.board, w.ticket),
        });
        send_all(&self.sender, out.as_object().expect("object"), &self.settings(), Some(&["push".to_string()])).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(v: Value) -> Card {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn only_a_text_the_alert_shows_whole_can_be_sent_from_it() {
        let c = |text: &str, files: Value| body_of(&card(json!({ "text": text, "files": files })));
        assert_eq!(c("The 12th works.", json!(["/a/cabinet-plan.pdf"])), ("The 12th works.\n\nWith cabinet-plan.pdf".into(), true));
        assert!(!c(&"a".repeat(281), json!([])).1);
        assert!(!c("a\nb\nc\nd\ne\nf\ng\nh\ni", json!([])).1);
        assert_eq!(with_files(&card(json!({ "files": ["a.pdf", "b.pdf", "c.pdf"] }))), "With a.pdf, b.pdf and c.pdf");
    }

    #[test]
    fn a_send_from_an_alert_is_told_once() {
        let (mut seen, mut out) = (HashSet::new(), Vec::new());
        let t = |state: &str, via: &str| card(json!({ "sendCards": [{ "id": "m_1", "state": state, "via": via }] }));
        follow("b", "t", &t("counting", "ticket"), &mut seen, &mut out);
        follow("b", "t", &t("sent", "ticket"), &mut seen, &mut out);
        assert!(out.is_empty());
        follow("b", "t", &t("approved", "alert"), &mut seen, &mut out);
        follow("b", "t", &t("sent", "alert"), &mut seen, &mut out);
        follow("b", "t", &t("sent", "alert"), &mut seen, &mut out);
        assert_eq!(out.len(), 1);
    }
}
