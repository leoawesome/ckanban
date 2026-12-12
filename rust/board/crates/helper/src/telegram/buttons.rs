//! One-tap buttons on an alert about a single ticket, so the user doesn't have to open the board for them:
//! - a Review alert: "Mark done" (Done, as the board's Mark done; reminders stop with the wait), then "Reopen" (back to
//!   Review) on the same message;
//! - a failed, blocked or cap-hit alert: "Retry" (a cap-hit one continues with the cap it stopped at), plus "Stop"
//!   while the ticket works; a stalled alert: "Retry" (restart the run) and "Stop". These alerts carry the ticket's
//!   spending cap line, since a retry costs money.
//!
//! The buttons' data is `<k>:<message id>` (`d` Mark done, `o` Reopen, `r` Retry, `s` Stop) on the stored helper
//! message, so they keep working as long as the alert (no 10-minute pending action). Every tap checks the ticket again
//! and runs the board's own route as the user (`Env::replay`), or sends into its chat like a reply.

use std::collections::HashSet;

use serde_json::{Value, json};

use super::replies::STALE_REPLY_MS;
use super::stores::{LinkItem, link_items};
use super::text::NOT_TAKING;
use super::{Button, Rows, Telegram};
use crate::helper::text::clock_time;
use crate::runs::js;
use ckanban_core::time::{iso, parse_date};

/// What Retry sends to a failed ticket (the board's own Retry under a failed run says the same).
pub const RETRY_FAILED: &str = "That run stopped with an error. Please try again from where you stopped.";
/// What Retry sends to a blocked ticket.
pub const RETRY_BLOCKED: &str = "Please try again from where you stopped. If you still can't go on, say exactly what you need from me.";

pub const MARK_DONE: &str = "Mark done";
pub const REOPEN: &str = "Reopen";
pub const RETRY: &str = "Retry";
pub const STOP: &str = "Stop";

/// Lines a tap adds under the alert's text (cut off again before the next one is added).
const DONE_LINE: &str = "\n\n✓ Marked done";
const REOPEN_LINE: &str = "\n\n↩ Back in Review";

/// The buttons an alert about one ticket offers.
#[derive(Clone, Debug, PartialEq)]
pub enum Offer {
    /// A Review alert: Mark done.
    Done,
    /// Failed, blocked, cap hit or stalled: Retry, and Stop when it works now.
    Retry { stop: bool },
    None,
}

/// The money as the board writes it ("$0.50").
fn usd(n: f64) -> String {
    format!("${n:.2}")
}

fn positive(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0)
}

/// The alert's text without the lines earlier taps added.
fn base_text(text: &str) -> &str {
    [DONE_LINE, REOPEN_LINE].iter().filter_map(|l| text.find(l)).min().map(|i| &text[..i]).unwrap_or(text)
}

impl Telegram {
    /// The one ticket a stored helper message is about (with its wait key), or None for a summary or no ticket.
    pub fn alert_item(&self, message_id: &str) -> Option<LinkItem> {
        one_item(self.items_of(message_id))
    }

    /// The buttons an alert about this ticket offers now.
    pub fn alert_offer(&self, item: &LinkItem) -> Offer {
        let Some(key) = item.key.as_deref().filter(|k| !k.is_empty()) else { return Offer::None };
        let Some(w) = self.helper.core.lock().waits.get(key).cloned() else { return Offer::None };
        if js::truthy(w.get("closedAt")) {
            return Offer::None;
        }
        let Some(t) = self.ticket(&item.board, &item.ticket_id) else { return Offer::None };
        if t.status == "done" {
            return Offer::None;
        }
        let running = self.running(&item.board, &item.ticket_id);
        let outcome = t.s("outcome").unwrap_or("");
        match w.get("kind").and_then(Value::as_str).unwrap_or("") {
            "review" if t.status == "review" && !running => Offer::Done,
            "failed" | "blocked" if matches!(outcome, "failed" | "blocked") => Offer::Retry { stop: running },
            "stalled" if running => Offer::Retry { stop: true },
            _ => Offer::None,
        }
    }

    /// The buttons (as `inline_keyboard` rows) and the line added to the alert's text, for a stored helper message.
    pub fn alert_buttons(&self, message_id: &str) -> (Vec<Value>, Option<String>) {
        let Some(item) = self.alert_item(message_id) else { return (vec![], None) };
        let b = |text: &str, k: char| json!({ "text": text, "callback_data": format!("{k}:{message_id}") });
        match self.alert_offer(&item) {
            Offer::Done => (vec![json!([b(MARK_DONE, 'd')])], None),
            Offer::Retry { stop } => {
                let mut row = vec![b(RETRY, 'r')];
                if stop {
                    row.push(b(STOP, 's'));
                }
                (vec![Value::Array(row)], Some(self.cap_line(&item.board, &item.ticket_id)))
            }
            Offer::None => (vec![], None),
        }
    }

    /// What a retry may spend: the cap a capped run continues with, else the ticket's (or board's) cap per run.
    pub fn cap_line(&self, board: &str, id: &str) -> String {
        let Some(t) = self.ticket(board, id) else { return String::new() };
        if t.s("outcome") == Some("blocked")
            && let Some(c) = positive(t.get("capHit").and_then(|c| c.get("capUsd")))
        {
            return format!("Retry continues with up to {} more (the cap it stopped at).", usd(c));
        }
        let own = if t.get("runCapUsd").and_then(Value::as_f64) == Some(0.0) {
            Some(None)
        } else {
            positive(t.get("capNextUsd")).or_else(|| positive(t.get("runCapUsd"))).map(Some)
        };
        // The board's own cap: its small settings file, read only when the ticket has none.
        let cap = own.unwrap_or_else(|| {
            let file = self.root.join("profiles").join(board).join("profile.json");
            let p = std::fs::read_to_string(file).ok().and_then(|x| js::parse(&x));
            positive(p.as_ref().and_then(|p| p.get("runCapUsd")))
        });
        match cap {
            Some(c) => format!("A retry can spend up to {} (its spending cap per run).", usd(c)),
            None => "A retry has no spending cap.".into(),
        }
    }

    /// Why the ticket can't be marked done now (the board's rules for closing a ticket from outside the board), or
    /// None. Its copy of the folder is checked with git on the blocking pool.
    pub async fn done_refusal(&self, slug: &str, id: &str) -> Option<String> {
        let t = self.ticket(slug, id)?;
        if self.running(slug, id) {
            return Some("It is working right now, so it can't be marked done. Stop it first, or wait for it to finish.".into());
        }
        if !js::truthy(t.get("workdir"))
            && let Some(wt) = t.get("worktree").and_then(Value::as_str).filter(|w| !w.is_empty()).map(str::to_string)
        {
            let unsaved = tokio::task::spawn_blocking(move || crate::tickets::routes::has_uncommitted_changes(&wt)).await.unwrap_or(true);
            if unsaved {
                return Some("It has changes in its copy of the folder that aren't saved yet, so it can't be marked done here. Open it on the board.".into());
            }
        }
        None
    }

    /// A tap on Mark done, Reopen, Retry or Stop (`k`) under the alert `tg` (stored message `mid`); `shown`: the
    /// message's text as Telegram has it. The tap's short answer.
    pub async fn on_ticket_tap(&self, k: char, mid: &str, chat_id: i64, tg: i64, shown: Option<&str>, update_id: Option<i64>) -> String {
        const GONE: &str = "That button no longer works.";
        if !self.taking() {
            return NOT_TAKING.into();
        }
        let Some(link) = self.links.get(chat_id, tg, &self.bot_id()).filter(|l| l.get("messageId").and_then(Value::as_str) == Some(mid)) else { return GONE.into() };
        let Some(item) = one_item(link_items(&link)) else { return GONE.into() };
        let (board, id) = (item.board.clone(), item.ticket_id.clone());
        let Some(t) = self.ticket(&board, &id).filter(|_| self.helper.core.board.has_profile(&board)) else {
            return "That ticket was deleted or moved to another board.".into();
        };
        let Some(out) = self.out(chat_id, false) else { return GONE.into() };
        let fallback = self.helper.core.message(mid).and_then(|m| m.get("oneLine").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| t.title.clone());
        let base = base_text(shown.unwrap_or(&fallback)).to_string();
        let at = clock_time(&iso(self.now()));
        let path = format!("/api/profiles/{board}/tickets/{id}");
        let with_open = |mut rows: Rows| {
            if let Some(u) = self.ticket_url(&board, &id) {
                rows.push(vec![Button::url("Open", &u)]);
            }
            rows
        };
        let err = |b: &Value, st: u16| short_err(b, st);
        match k {
            'd' => {
                if t.status == "done" {
                    return "It is already done.".into();
                }
                if t.status != "review" {
                    return "It isn't in Review any more, so I didn't mark it done.".into();
                }
                if let Some(why) = self.done_refusal(&board, &id).await {
                    return why;
                }
                let (st, b) = self.env.replay("PATCH".into(), path, json!({ "status": "done" })).await;
                if st >= 400 {
                    return format!("Couldn't mark it done: {}", err(&b, st));
                }
                // Closed here, before the wait closes: the "answered" edit doesn't take the Reopen button away.
                self.links.mark_closed(&link, self.now());
                let rows = with_open(vec![vec![Button::data(REOPEN, format!("o:{mid}"))]]);
                out.edit(tg, &format!("{base}{DONE_LINE} {at}"), Some(rows)).await;
                "Marked done".into()
            }
            'o' => {
                if t.status != "done" {
                    return "It isn't done any more.".into();
                }
                let (st, b) = self.env.replay("PATCH".into(), path, json!({ "status": "review" })).await;
                if st >= 400 {
                    return format!("Couldn't reopen it: {}", err(&b, st));
                }
                let rows = with_open(vec![vec![Button::data(MARK_DONE, format!("d:{mid}"))]]);
                out.edit(tg, &format!("{base}{REOPEN_LINE} {at}"), Some(rows)).await;
                "Back in Review".into()
            }
            'r' => {
                let link_at = link.get("at").and_then(Value::as_str).and_then(parse_date).unwrap_or(f64::NAN);
                if !(self.now() - link_at <= STALE_REPLY_MS) {
                    return "That alert is more than a day old, so I didn't retry. Retry on the board, or from a newer alert.".into();
                }
                if t.status == "done" {
                    return "It is done, so I didn't retry it.".into();
                }
                let report = || self.env.patch_telegram(&board, &id, json!({ "telegramReport": { "tg": tg, "chatId": chat_id, "at": iso(self.now()) } }));
                let outcome = t.s("outcome").unwrap_or("").to_string();
                if self.running(&board, &id) {
                    if !js::truthy(t.get("stalled")) {
                        return "It is already working again.".into();
                    }
                    let (st, b) = self.env.replay("POST".into(), format!("{path}/stall"), json!({ "action": "restart" })).await;
                    if st >= 400 {
                        return format!("Couldn't restart it: {}", err(&b, st));
                    }
                    report();
                } else if let Some(cap) = positive(t.get("capHit").and_then(|c| c.get("capUsd"))).filter(|_| outcome == "blocked") {
                    let (st, b) = self.env.replay("POST".into(), format!("{path}/cap-continue"), json!({ "addUsd": cap })).await;
                    if st >= 400 {
                        return format!("Couldn't retry it: {}", err(&b, st));
                    }
                    report();
                } else if outcome == "failed" || outcome == "blocked" {
                    let text = if outcome == "failed" { RETRY_FAILED } else { RETRY_BLOCKED };
                    let from = json!({ "updateId": update_id.unwrap_or(-(self.now() as i64)), "tg": tg, "chatId": chat_id, "key": item.key });
                    match self.env.chat_from_telegram(&board, &id, text, from).await {
                        Ok(true) => {}
                        Ok(false) => return "Already sent".into(),
                        Err(e) => return format!("Couldn't retry it: {}", js::head16(&e, 150)),
                    }
                } else {
                    return "It isn't failed or blocked any more, so I didn't start it again.".into();
                }
                self.links.mark_closed(&link, self.now());
                out.edit(tg, &format!("{base}\n\n↻ Retried {at}. I'll reply here when it has news."), Some(with_open(vec![]))).await;
                "Retrying".into()
            }
            's' => {
                if !self.running(&board, &id) {
                    return "It isn't working now, so there was nothing to stop.".into();
                }
                let (st, b) = if js::truthy(t.get("stalled")) {
                    self.env.replay("POST".into(), format!("{path}/stall"), json!({ "action": "stop" })).await
                } else {
                    self.env.replay("POST".into(), format!("{path}/stop"), Value::Null).await
                };
                if st >= 400 {
                    return format!("Couldn't stop it: {}", err(&b, st));
                }
                if b.get("stopped") == Some(&Value::Bool(false)) {
                    return "It had already stopped.".into();
                }
                self.links.mark_closed(&link, self.now());
                out.edit(tg, &format!("{base}\n\n■ Stopped {at}"), Some(with_open(vec![]))).await;
                "Stopped".into()
            }
            _ => GONE.into(),
        }
    }
}

/// The only ticket of a message's items (several items about the same ticket count once).
fn one_item(items: Vec<LinkItem>) -> Option<LinkItem> {
    let mut seen = HashSet::new();
    let distinct: Vec<LinkItem> = items.into_iter().filter(|i| !i.ticket_id.is_empty() && seen.insert(format!("{}/{}", i.board, i.ticket_id))).collect();
    if distinct.len() == 1 { distinct.into_iter().next() } else { None }
}

fn short_err(b: &Value, st: u16) -> String {
    let e = b.get("error").map(js::to_string).unwrap_or_else(|| format!("error {st}"));
    js::head16(&e, 150).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_text_drops_earlier_tap_lines() {
        assert_eq!(base_text("Alert\n\nwhy"), "Alert\n\nwhy");
        assert_eq!(base_text("Alert\n\n✓ Marked done 10:00"), "Alert");
        assert_eq!(base_text("Alert\n\n↩ Back in Review 10:05"), "Alert");
    }

    #[test]
    fn one_item_only_for_a_single_ticket() {
        let a = LinkItem::new("b", "t1", Some("k1"));
        let a2 = LinkItem::new("b", "t1", Some("k2"));
        let c = LinkItem::new("b", "t2", None);
        assert_eq!(one_item(vec![a.clone(), a2]), Some(a.clone()));
        assert_eq!(one_item(vec![a, c]), None);
        assert_eq!(one_item(vec![]), None);
    }
}
