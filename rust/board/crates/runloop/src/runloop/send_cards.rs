//! Send cards in the run loop (`tickets::send_cards` keeps them): their routes, and handing the user's yes to the AI
//! once the 10 seconds of Undo are over.
//!
//! The yes goes into the chat of the ticket that offered the message, as a board message the chat hides. The card is
//! the only place that says what is due, so a restart in those seconds loses nothing: `recover_sends` looks through the
//! loaded lists once at start, and a yes that already reached the chat (its mark is there) is not given twice.
//!
//! The ticker looks only at the tickets in `Due`, not at every ticket.

use std::collections::HashMap;

use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::board::{RunLoop, now_iso, obj, ts};
use super::types::ChatOptions;
use crate::index::ticket::Tk;
use crate::tickets::routes::{Reply, Req, Writes, body_obj, user_only_refusal};
use crate::tickets::send_cards::{self, approve_due, cards, handed_over, next_due, yes_mark, yes_text};
use crate::tickets::writer::Refusal;

/// Time between two tries to give a yes to a chat that can't take it now (it is stopping, or being rewound).
const RETRY_MS: f64 = 5_000.0;
/// After this the card says the message was not sent and the user can press Send again.
const GIVE_UP_MS: f64 = 120_000.0;
/// How much of a conversation's end is looked through for a yes that was given right before a stop.
const TAIL: u64 = 4 * 1024 * 1024;

/// When a ticket is looked at next, and since when its yes can't be given.
#[derive(Clone, Copy)]
struct Wait {
    at: f64,
    failing: Option<f64>,
}

/// A run that is over is looked at again this much later before its message counts as unclear.
const IDLE_MS: f64 = 10_000.0;

/// The tickets with a yes on its way, by (board, ticket); and those whose AI has its yes and hasn't said yet what
/// became of the message: when they are looked at next, and whether the AI was idle at the last look.
#[derive(Default)]
pub struct Due(Mutex<HashMap<(String, String), Wait>>, Mutex<HashMap<(String, String), (f64, bool)>>);

/// The board message that gives the yes to these cards: "send-m_a-m_b".
fn yes_id(ids: &[String]) -> String {
    format!("send-{}", ids.join("-"))
}

fn yes_cards(msg: &str) -> Option<Vec<&str>> {
    let l: Vec<&str> = msg.strip_prefix("send-")?.split('-').collect();
    l.iter().all(|i| i.starts_with("m_")).then_some(l)
}

pub(super) fn is_yes(msg: &str) -> bool {
    yes_cards(msg).is_some()
}

fn yes_message(cards: &[Map<String, Value>]) -> String {
    crate::prompts::js::context("Board: the user approved a message; send it", &yes_text(cards), &[(crate::sessions::markers::HIDDEN_ATTR, crate::sessions::markers::HIDDEN_RESUME.to_string())])
}

fn id_of(c: &Map<String, Value>) -> String {
    c.get("id").and_then(Value::as_str).unwrap_or("").to_string()
}

fn own(req: &Req, slug: &str, id: &str, what: &str) -> Result<(), Refusal> {
    if req.agent.is_none() && req.own_run(slug, id) {
        return Ok(());
    }
    Err((403, format!("{what} works only from a ticket's own run or chat. Give the ticket's teammate the text, or show it to the user in your reply")))
}

pub(super) fn answer(runs: &RunLoop, w: &Writes, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
    let (tickets, root) = (&runs.tickets, runs.root.as_path());
    match rest {
        [] => {
            own(req, slug, id, "offer_message")?;
            let card = send_cards::offer(tickets, root, slug, id, &body_obj(req)?)?;
            runs.after_change(slug, id);
            Ok(Reply::Json(201, json!({ "card": card })))
        }
        ["check"] => {
            own(req, slug, id, "Checking a message")?;
            let stopped = send_cards::check(tickets, slug, id, &body_obj(req)?)?;
            if stopped.is_some() {
                runs.after_change(slug, id);
            }
            Ok(Reply::Json(200, json!({ "stopped": stopped.is_some(), "card": stopped })))
        }
        [card, "report"] => {
            own(req, slug, id, "update_message")?;
            let card = send_cards::report(tickets, root, slug, id, card, &body_obj(req)?)?;
            runs.after_change(slug, id);
            Ok(Reply::Json(200, json!({ "card": card })))
        }
        [card, "send"] => {
            // Only the user's own page or phone: a run that presses Send would approve its own message.
            if req.not_user() || req.huddle || !(req.user)() {
                return Err(user_only_refusal("Sending a message from its card"));
            }
            let b = body_obj(req)?;
            // Its AI works again and may be sending it right now.
            if let Some(t) = runs.get(slug, id)
                && cards(&t.json).iter().any(|c| id_of(c) == *card && send_cards::unsure(c) && runs.has_it(slug, send_cards::sender(c, id), &yes_mark(c)))
            {
                return Err((409, "The teammate is working on this ticket again. Wait until it is done before you send this once more.".into()));
            }
            let (t, c) = send_cards::send(tickets, slug, id, card, &b)?;
            runs.watch_sends(slug, &t);
            Ok(Reply::Json(200, json!({ "card": c, "ticket": w.view_pub(slug, &t) })))
        }
        [card, what @ ("undo" | "dismiss" | "restore")] => {
            req.no_strangers("Answering a message's card")?;
            if req.run.is_some() && !req.own_run(slug, id) {
                return Err((403, "Answering a message's card is for the user and the ticket's own run".into()));
            }
            let (t, c) = match *what {
                "undo" => send_cards::undo(tickets, slug, id, card)?,
                _ => send_cards::put_away(tickets, slug, id, card, *what == "dismiss")?,
            };
            runs.after_change(slug, id);
            let t = if *what == "dismiss" { runs.close_ask_for_cards(slug, &t).unwrap_or(t) } else { t };
            Ok(Reply::Json(200, json!({ "card": c, "ticket": w.view_pub(slug, &t) })))
        }
        _ => Err((404, "not found".into())),
    }
}

impl RunLoop {
    /// The ticket has a yes on its way: the ticker looks at it when it is due.
    fn watch_sends(&self, slug: &str, t: &Tk) {
        if let Some(at) = next_due(&t.json) {
            self.send_due.0.lock().insert((slug.to_string(), t.id.clone()), Wait { at, failing: None });
        }
    }

    /// A card of ticket `id` (or of its main ticket, for a hidden task) changed: a yes the AI hasn't read and that no
    /// longer stands is taken back, and a message that is always OK is waited for.
    fn after_change(&self, slug: &str, id: &str) {
        let Ok(host) = send_cards::host_of(&self.tickets, slug, id) else { return };
        self.watch_reports(slug, &host);
        let approved: Vec<Map<String, Value>> = cards(&host.json).into_iter().filter(|c| c.get("state").and_then(Value::as_str) == Some("approved")).cloned().collect();
        let mut senders: Vec<String> = cards(&host.json).into_iter().map(|c| send_cards::sender(c, &host.id).to_string()).collect();
        senders.sort();
        senders.dedup();
        for s in senders {
            self.take_back(slug, &s, &approved);
        }
    }

    /// Leaves in ticket `id`'s waiting messages only the yeses to `approved` cards.
    fn take_back(&self, slug: &str, id: &str, approved: &[Map<String, Value>]) {
        let Some(t) = self.get(slug, id) else { return };
        let stale = |x: &Value| {
            x.get("id").and_then(Value::as_str).and_then(yes_cards).is_some_and(|l| {
                let text = x.get("text").and_then(Value::as_str).unwrap_or("");
                l.iter().any(|i| !approved.iter().any(|c| id_of(c) == *i && text.contains(&yes_mark(c))))
            })
        };
        if !t.get("queued").and_then(Value::as_array).is_some_and(|q| q.iter().any(stale)) {
            return;
        }
        let _g = self.decide.lock();
        let fix = |q: &mut Vec<Value>| {
            q.retain_mut(|x| {
                if !stale(x) {
                    return true;
                }
                let text = x.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                let ids = x.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let keep: Vec<Map<String, Value>> = approved.iter().filter(|c| yes_cards(&ids).is_some_and(|l| l.contains(&id_of(c).as_str())) && text.contains(&yes_mark(c))).cloned().collect();
                if keep.is_empty() {
                    return false;
                }
                x["id"] = yes_id(&keep.iter().map(id_of).collect::<Vec<_>>()).into();
                x["text"] = yes_message(&keep).into();
                true
            });
        };
        let r = self.tickets.update_with(slug, id, |meta| {
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            fix(&mut q);
            let mut p = obj(json!({ "queued": q }));
            p.extend(super::queue::in_undo(meta, fix));
            Ok(p)
        });
        match r {
            Ok(t) if t.is("slotWait") && self.waiting(slug, id).is_empty() => {
                let _ = self.tickets.cancel_slot_wait(slug, id);
            }
            Err((_, e)) => eprintln!("[board] {slug}/{id}: a message's old yes can't be taken back: {e}"),
            _ => {}
        }
    }

    /// Whether the AI of ticket `id` works, or will: it has the yes among its waiting messages, or waits to carry on.
    fn has_it(&self, slug: &str, id: &str, mark: &str) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        self.is_running(slug, id) || t.is("limit") || t.is("interrupted") || t.get("queued").and_then(Value::as_array).is_some_and(|q| q.iter().any(|x| x.get("text").and_then(Value::as_str).is_some_and(|s| s.contains(mark))))
    }

    /// The ticket's AI has a yes and hasn't said what became of the message: looked at until it does.
    fn watch_reports(&self, slug: &str, t: &Tk) {
        if cards(&t.json).iter().any(|c| send_cards::unreported(c)) {
            self.send_due.1.lock().entry((slug.to_string(), t.id.clone())).or_insert((self.now() + RETRY_MS, false));
        }
    }

    /// Runs that ended without a word about their message: its card asks the user to look. A yes that was stopped
    /// before the AI read it was surely not used, and the card says so.
    fn reports_tick(&self, now: f64) {
        let due: Vec<((String, String), bool)> = self.send_due.1.lock().iter().filter(|(_, w)| w.0 <= now).map(|(k, w)| (k.clone(), w.1)).collect();
        for ((slug, host), was_idle) in due {
            let list: Vec<Map<String, Value>> = self.get(&slug, &host).map(|t| cards(&t.json).into_iter().filter(|c| send_cards::unreported(c)).cloned().collect()).unwrap_or_default();
            if list.is_empty() {
                self.send_due.1.lock().remove(&(slug, host));
                continue;
            }
            let unread = |c: &Map<String, Value>| {
                self.get(&slug, send_cards::sender(c, &host)).is_some_and(|t| {
                    t.get("queued").and_then(Value::as_array).is_some_and(|q| {
                        q.iter().any(|x| x.get("state").and_then(Value::as_str) == Some("unsent") && x.get("text").and_then(Value::as_str).is_some_and(|s| s.contains(&yes_mark(c))))
                    })
                })
            };
            let stopped: Vec<String> = list.iter().filter(|c| unread(c)).map(id_of).collect();
            let idle: Vec<String> = list.iter().filter(|c| !self.has_it(&slug, send_cards::sender(c, &host), &yes_mark(c))).map(id_of).collect();
            let done = if !stopped.is_empty() {
                handed_over(&self.tickets, &slug, &host, &stopped, Some("The teammate was stopped before it got your yes.")).map(|()| self.after_change(&slug, &host))
            } else if !idle.is_empty() && was_idle {
                send_cards::mark_unsure(&self.tickets, &slug, &host, &idle).map(|_| ())
            } else {
                Ok(())
            };
            if let Err((_, e)) = done {
                eprintln!("[board] {slug}/{host}: {e}");
            }
            let wait = if idle.is_empty() { RETRY_MS } else { IDLE_MS };
            self.send_due.1.lock().insert((slug, host), (now + wait, !idle.is_empty()));
        }
    }

    /// The user turned down the last card a run ended on: its "Needs your answer" is answered too, unless the run also
    /// left a question.
    fn close_ask_for_cards(&self, slug: &str, t: &Tk) -> Option<std::sync::Arc<Tk>> {
        if !t.outcome_is("needs_input") || crate::index::family::ask_closed(t) || cards(&t.json).iter().any(|c| send_cards::asks(c)) {
            return None;
        }
        if self.is_running(slug, &t.id) || !self.open_form(t).is_empty() || self.keys_open(t) {
            return None;
        }
        let run = t.get("runEndedAt").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(""));
        let sid = ts(t, "sessionId").unwrap_or("").to_string();
        let closed = self.tickets.update_with(slug, &t.id, move |meta| {
            let mut c = meta.get("closedForms").and_then(Value::as_object).cloned().unwrap_or_default();
            c.insert("send-cards".into(), json!({ "at": now_iso(), "by": "user", "run": run, "sessionId": sid }));
            Ok(obj(json!({ "closedForms": c })))
        });
        closed.ok()
    }

    /// After a start: the yeses the last stop left on their way (in memory lists; `recover` has run).
    pub fn recover_sends(&self) {
        for slug in self.boards() {
            for t in self.tickets.list(&slug).tickets.iter() {
                self.watch_reports(&slug, t);
                if next_due(&t.json).is_none() {
                    continue;
                }
                // Approved and not marked as given: the stop may have come right after the chat got it.
                let given: Vec<String> = cards(&t.json)
                    .into_iter()
                    .filter(|c| send_cards::undelivered(c) && self.has_yes(&slug, send_cards::sender(c, &t.id), &yes_mark(c), true))
                    .filter_map(|c| c.get("id")?.as_str().map(str::to_string))
                    .collect();
                if !given.is_empty() && let Err((_, e)) = handed_over(&self.tickets, &slug, &t.id, &given, None) {
                    eprintln!("[board] {slug}/{}: {e}", t.id);
                }
                if let Some(t) = self.get(&slug, &t.id) {
                    self.watch_sends(&slug, &t);
                }
            }
        }
    }

    /// Whether ticket `id` has the yes named `mark` already: among its waiting messages, or (`deep`) at the end of its
    /// conversation. Blocking.
    fn has_yes(&self, slug: &str, id: &str, mark: &str, deep: bool) -> bool {
        let Some(t) = self.get(slug, id) else { return false };
        // The waiting messages and a run cut off keep their text; the cards themselves hold no mark.
        if Value::Object(t.json.clone()).to_string().contains(mark) {
            return true;
        }
        if !deep {
            return false;
        }
        let Some(file) = ts(&t, "sessionId").and_then(|s| crate::provider::transcript(crate::provider::terminal::session_ai(&t.json), s)) else { return false };
        tail(&file).is_some_and(|s| s.contains(mark))
    }

    /// One look at the yeses that are due. Blocking; called twice a second and cheap when nothing is.
    pub fn sends_tick(&self) {
        let now = self.now();
        self.reports_tick(now);
        let due: Vec<((String, String), Wait)> = self.send_due.0.lock().iter().filter(|(_, w)| w.at <= now).map(|(k, w)| (k.clone(), *w)).collect();
        for ((slug, host), wait) in due {
            // The next start of the board gives it.
            if self.shutting_down() {
                return;
            }
            let failing = self.give_yes(&slug, &host, now, wait.failing);
            // Read under the map's lock: a Send saved right now adds itself after this, and is not taken out again.
            let mut map = self.send_due.0.lock();
            let next = self.get(&slug, &host).and_then(|t| next_due(&t.json));
            let key = (slug, host);
            match next {
                Some(at) => map.insert(key, Wait { at: if failing.is_some() { at.max(now + RETRY_MS) } else { at }, failing }),
                None => map.remove(&key),
            };
        }
    }

    /// Gives the due yeses of one ticket's cards, each to the ticket that offered it. Since when it fails, or None.
    fn give_yes(&self, slug: &str, host: &str, now: f64, failing: Option<f64>) -> Option<f64> {
        let list = match approve_due(&self.tickets, &self.root, slug, host, now) {
            Ok(l) => l,
            // The ticket is gone: `next_due` finds nothing and it is forgotten.
            Err((404, _)) => return None,
            Err((_, e)) => {
                eprintln!("[board] {slug}/{host}: a message's yes can't be saved: {e}");
                return Some(failing.unwrap_or(now));
            }
        };
        let mut by: Vec<(String, Vec<Map<String, Value>>)> = Vec::new();
        for c in list {
            let to = send_cards::sender(&c, host).to_string();
            match by.iter_mut().find(|(k, _)| *k == to) {
                Some((_, v)) => v.push(c),
                None => by.push((to, vec![c])),
            }
        }
        let mut bad = None;
        for (id, cards) in by {
            let ids: Vec<String> = cards.iter().filter_map(|c| c.get("id")?.as_str().map(str::to_string)).collect();
            let mark = yes_mark(&cards[0]);
            let text = yes_message(&cards);
            let r = self.chat(slug, &id, &text, ChatOptions { board_resume: true, msg_id: Some(yes_id(&ids)), ..Default::default() });
            let error = match r {
                Ok(_) => None,
                // It is among the ticket's waiting messages although its run didn't start: it is given with them.
                Err(_) if self.has_yes(slug, &id, &mark, false) => None,
                Err(e) => Some(e.message),
            };
            let said = match &error {
                None => handed_over(&self.tickets, slug, host, &ids, None),
                Some(e) if self.get(slug, &id).is_none() || failing.is_some_and(|f| now - f >= GIVE_UP_MS) => {
                    handed_over(&self.tickets, slug, host, &ids, Some(&format!("The teammate couldn't be told to send it: {e}")))
                }
                Some(_) => {
                    bad = Some(failing.unwrap_or(now));
                    Ok(())
                }
            };
            if let Err((_, e)) = said {
                eprintln!("[board] {slug}/{host}: {e}");
            }
        }
        if let Some(t) = self.get(slug, host) {
            self.watch_reports(slug, &t);
        }
        bad
    }
}

/// The last part of a conversation file, as text.
fn tail(file: &std::path::Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(file).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(TAIL))).ok()?;
    let mut buf = Vec::new();
    f.take(TAIL).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::super::test_board::{Board, board, open, ticket};
    use super::*;

    fn m(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn waiting(b: &Board, title: &str) -> (String, String) {
        let id = ticket(b, title, json!({ "status": "review", "outcome": "needs_input" }));
        let c = send_cards::offer(&b.core.tickets, &b.runs.root, "b", &id, &m(json!({ "to": "Mei Ling", "where": "WhatsApp", "text": "The 12th works." }))).unwrap();
        (id, c["id"].as_str().unwrap().to_string())
    }

    fn press(runs: &RunLoop, id: &str, card: &str) {
        let (t, _) = send_cards::send(&runs.tickets, "b", id, card, &m(json!({ "version": 1 }))).unwrap();
        runs.watch_sends("b", &t);
    }

    fn card(runs: &RunLoop, id: &str) -> Map<String, Value> {
        cards(&runs.get("b", id).unwrap().json)[0].clone()
    }

    /// The 10 seconds are over.
    fn over(runs: &RunLoop, id: &str) {
        runs.tickets
            .update_with("b", id, |meta| {
                let mut l = meta["sendCards"].clone();
                l[0]["goAt"] = "2026-01-01T00:00:00.000Z".into();
                Ok(m(json!({ "sendCards": l })))
            })
            .unwrap();
        let t = runs.get("b", id).unwrap();
        runs.watch_sends("b", &t);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_yes_goes_to_the_chat_once_after_the_undo_time() {
        let b = board();
        let (id, c) = waiting(&b, "Reply");
        press(&b.runs, &id, &c);
        b.runs.sends_tick();
        assert_eq!(card(&b.runs, &id)["state"], "counting");
        over(&b.runs, &id);
        b.runs.sends_tick();
        let now = card(&b.runs, &id);
        assert_eq!(now["state"], "approved", "{now:?}");
        assert!(now["given"].is_string());
        assert!(b.runs.send_due.0.lock().is_empty());
        let given = now["given"].clone();
        b.runs.sends_tick();
        assert_eq!(card(&b.runs, &id)["given"], given);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_restart_keeps_the_yes_and_gives_it_once() {
        let b = board();
        let (id, c) = waiting(&b, "Reply");
        press(&b.runs, &id, &c);
        over(&b.runs, &id);
        // The last board saved the yes and stopped before the chat got it.
        let list = approve_due(&b.runs.tickets, &b.runs.root, "b", &id, b.runs.now()).unwrap();
        let profile: Value = serde_json::from_slice(&std::fs::read(b.runs.root.join("profiles/b/profile.json")).unwrap()).unwrap();
        let (_core, runs): (_, Arc<RunLoop>) = open(&b.runs.root, profile);
        runs.recover_sends();
        assert!(runs.send_due.0.lock().contains_key(&("b".to_string(), id.clone())));
        // The same, but the chat has it among its waiting messages already: nothing is given again.
        runs.send_due.0.lock().clear();
        runs.patch("b", &id, m(json!({ "queued": [{ "id": "q", "text": yes_text(&list), "at": "2026-01-01T00:00:00.000Z", "state": "queued" }] }))).unwrap();
        runs.recover_sends();
        assert!(runs.send_due.0.lock().is_empty());
        assert!(card(&runs, &id)["given"].is_string());
    }

    /// Two approved cards whose one yes waits unread, as after a usage limit.
    fn unread(b: &Board) -> (String, Vec<String>) {
        let (id, c) = waiting(b, "Reply");
        let two = send_cards::offer(&b.core.tickets, &b.runs.root, "b", &id, &m(json!({ "to": "Tan", "where": "Slack", "text": "Ready." }))).unwrap();
        let ids = vec![c, id_of(&two)];
        for c in &ids {
            press(&b.runs, &id, c);
        }
        let list = approve_due(&b.runs.tickets, &b.runs.root, "b", &id, b.runs.now() + 11_000.0).unwrap();
        handed_over(&b.runs.tickets, "b", &id, &ids, None).unwrap();
        b.runs.patch("b", &id, m(json!({ "limit": { "resetAt": null }, "queued": [{ "id": yes_id(&ids), "text": yes_message(&list), "at": now_iso(), "state": "held" }] }))).unwrap();
        (id, ids)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_card_that_changes_takes_its_unread_yes_back_and_leaves_the_others() {
        let b = board();
        let (id, ids) = unread(&b);
        // While it waits, nothing is unclear.
        b.runs.watch_reports("b", &b.runs.get("b", &id).unwrap());
        for n in 1..5 {
            b.runs.reports_tick(b.runs.now() + 60_000.0 * f64::from(n));
        }
        assert!(cards(&b.runs.get("b", &id).unwrap().json).iter().all(|c| !send_cards::unsure(c)));
        let queued = || b.runs.get("b", &id).unwrap().get("queued").and_then(Value::as_array).cloned().unwrap();
        send_cards::offer(&b.runs.tickets, &b.runs.root, "b", &id, &m(json!({ "id": ids[0], "text": "The 13th works." }))).unwrap();
        b.runs.after_change("b", &id);
        assert_eq!(queued().len(), 1);
        assert_eq!(queued()[0]["id"], yes_id(&ids[1..]));
        let text = queued()[0]["text"].as_str().unwrap().to_string();
        assert!(text.contains("Ready.") && !text.contains("The 12th"), "{text}");
        send_cards::report(&b.runs.tickets, &b.runs.root, "b", &id, &ids[1], &m(json!({ "state": "withdrawn" }))).unwrap();
        b.runs.after_change("b", &id);
        assert!(queued().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_ended_run_without_a_word_asks_the_user_also_for_a_hidden_task() {
        let b = board();
        let (id, c) = waiting(&b, "Reply");
        let task = ticket(&b, "Task", json!({ "status": "review" }));
        b.runs.tickets.update_with("b", &id, |meta| {
            let mut l = meta["sendCards"].clone();
            l[0]["from"] = task.clone().into();
            Ok(m(json!({ "sendCards": l })))
        }).unwrap();
        press(&b.runs, &id, &c);
        approve_due(&b.runs.tickets, &b.runs.root, "b", &id, b.runs.now() + 11_000.0).unwrap();
        handed_over(&b.runs.tickets, "b", &id, std::slice::from_ref(&c), None).unwrap();
        b.runs.watch_reports("b", &b.runs.get("b", &id).unwrap());
        b.runs.reports_tick(b.runs.now() + 6_000.0);
        assert!(!card(&b.runs, &id).contains_key("unsure"));
        b.runs.reports_tick(b.runs.now() + 20_000.0);
        assert_eq!(card(&b.runs, &id)["unsure"], true);
        // The user closes it: it is over.
        assert_eq!(send_cards::put_away(&b.runs.tickets, "b", &id, &c, true).unwrap().1["state"], "dismissed");
    }

    #[test]
    fn a_yes_is_known_by_its_id() {
        assert!(is_yes("send-m_a1-m_b2"));
        assert!(!is_yes("send-later") && !is_yes("m_a1"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn not_now_answers_a_run_that_only_asked_with_its_card() {
        let b = board();
        let (id, c) = waiting(&b, "Reply");
        let (t, _) = send_cards::put_away(&b.runs.tickets, "b", &id, &c, true).unwrap();
        let t = b.runs.close_ask_for_cards("b", &t).unwrap();
        assert!(crate::index::family::ask_closed(&t));
    }
}
