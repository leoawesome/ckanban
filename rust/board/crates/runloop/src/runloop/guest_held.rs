//! A message to a visitor who rests. When the guest a message asks (`@codex`, a teammate) is at its usage limit, its
//! turn is kept with status "held" and `restsTill` (its reset, when known) instead of failing: it survives a restart,
//! is kept past the 30-turn cut, and the limit watcher (`guest_holds_tick`) starts it once that AI can run. A turn the
//! limit cut off with no answer and no file changed is held again. An AI that isn't installed or signed in still fails
//! at once, as before. A turn whose teammate was deleted before it started is kept the same way, with `gone`: nobody
//! answers in its place. At most `QUEUE_MAX` held turns per guest; the user edits, takes back or sends one now through
//! the same `queued/:id` routes as a waiting message to the ticket's own AI.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, obj};
use super::guest::{GuestWho, Job, Pick, QUEUE_MAX};
use super::writer::{By, Writer};
use crate::index::ticket::Tk;
use crate::provider::choice::{self, AiInfo};
use crate::provider::provider_name;

pub const HELD: &str = "held";
/// The user's line a stub keeps (`guest::TEXT_MAX`); a longer one is kept whole in `fullText` while it waits.
pub const TEXT_MAX: usize = 4000;

/// Some(reset): `ai` is installed and signed in but at its usage limit (reset as ISO, when known). None: it can run,
/// or it can't for another reason (that turn fails as before).
pub fn rests(ais: &[AiInfo], ai: &str) -> Option<Option<String>> {
    ais.iter().find(|i| i.id == ai).filter(|i| i.ready && i.at_limit).map(|i| i.reset_at.clone())
}

/// "Codex is at its limit till 16:00: the message waits and @codex answers when it is back."
pub fn held_line(ai: &str, who: &str, till: Option<f64>, now: f64) -> String {
    let name = provider_name(ai);
    match till.filter(|r| *r > now) {
        Some(r) => format!("{name} is at its limit till {}: the message waits and {who} answers when it is back.", super::limit::clock_time(r, now)),
        None => format!("{name} is at its usage limit: the message waits and {who} answers when it is back."),
    }
}

/// "@gpt was deleted, so nobody answers this. Take it back, or ask someone else."
pub(super) fn gone_line(who: Option<&crate::team::who::Who>, key: &str) -> String {
    let who = super::seat::mention(who, key);
    format!("{who} was deleted, so nobody answers this. Take it back, or ask someone else.")
}

/// The fields that make a turn stub held.
pub fn held_fields(ai: &str, who: &str, till: Option<f64>, now: f64) -> Map<String, Value> {
    obj(json!({
        "status": HELD,
        "statusLine": held_line(ai, who, till, now),
        "restsTill": till.map(|r| Value::from(ckanban_core::time::iso(r))).unwrap_or(Value::Null),
        "heldAt": ckanban_core::time::iso(now),
    }))
}

/// The words of a turn that the ticket shows cut: kept whole while it waits.
pub fn full_text(text: &str) -> Option<(String, Value)> {
    (text.chars().count() > TEXT_MAX).then(|| ("fullText".to_string(), Value::from(text)))
}

/// A held turn's words, whole.
pub fn words(stub: &Map<String, Value>) -> String {
    stub.get("fullText").and_then(Value::as_str).or_else(|| stub.get("text").and_then(Value::as_str)).unwrap_or("").to_string()
}

/// Whose words they are: only the user's own wait for a visitor, unless somebody else changed them since.
fn held_writer(stub: &Map<String, Value>) -> Writer {
    let w = Writer::of(stub);
    if w.by == By::Old { By::User.into() } else { w }
}

/// Why a turn can't be changed or taken back: it was sent, or it is gone.
fn not_held(turns: &[Value], turn: &str) -> (u16, String) {
    match turns.iter().find(|x| x.get("id").and_then(Value::as_str) == Some(turn)).and_then(|x| x.get("key")).and_then(Value::as_str) {
        Some(key) => (409, format!("this message was already sent to {}", super::seat::mention(None, key))),
        None => (404, "message not found".into()),
    }
}

/// Without a reset time, a turn its limit cut off is tried again after this long.
const UNKNOWN_RESET_MS: f64 = 30.0 * 60_000.0;

/// A turn its limit cut off (`cutOff`) waits for the reset its AI named, whatever the meters say: not every AI has one
/// that shows the limit, and the turn would start again on every pass. Any other held turn goes by the meters.
fn cut_over(stub: &Map<String, Value>, now: f64) -> bool {
    if stub.get("cutOff") != Some(&Value::Bool(true)) {
        return true;
    }
    let at = |k: &str| stub.get(k).and_then(Value::as_str).and_then(ckanban_core::time::parse_date);
    match at("restsTill") {
        Some(r) => r + super::limit::CONTINUE_DELAY_MS <= now,
        None => at("heldAt").is_none_or(|h| h + UNKNOWN_RESET_MS <= now),
    }
}

fn is_held(x: &Value) -> bool {
    x.get("status").and_then(Value::as_str) == Some(HELD)
}

/// How many turns of guest `key` are held on this ticket.
pub fn held_count(t: &Tk, key: &str) -> usize {
    t.get("guestTurns").and_then(Value::as_array).map_or(0, |a| a.iter().filter(|x| is_held(x) && x.get("key").and_then(Value::as_str) == Some(key)).count())
}

/// Keeps the newest `keep` turns, and every held one besides (it still has to run).
pub fn cut_turns(mut turns: Vec<Value>, keep: usize) -> Vec<Value> {
    while turns.len() > keep {
        match turns.iter().position(|t| !is_held(t)) {
            Some(i) => {
                turns.remove(i);
            }
            None => break,
        }
    }
    turns
}

fn turn_of(t: &Tk, turn: &str) -> Option<Map<String, Value>> {
    t.get("guestTurns")?.as_array()?.iter().find(|x| x.get("id").and_then(Value::as_str) == Some(turn)).and_then(Value::as_object).cloned()
}

fn pick_of(runs: &RunLoop, slug: &str, stub: &Map<String, Value>) -> Option<Pick> {
    let key = stub.get("key").and_then(Value::as_str)?.to_string();
    let who = match stub.get("kind").and_then(Value::as_str) {
        Some("teammate") => GuestWho::Teammate(key.clone()),
        _ => GuestWho::Ai(choice::ai_id(&key)?),
    };
    Some(Pick { handle: super::seat::display_handle(runs.who(slug).as_deref(), &key), key, who, others: Vec::new() })
}

impl RunLoop {
    /// The held guest turn `turn` of ticket `id`, if it is one.
    pub fn held_guest_turn(&self, slug: &str, id: &str, turn: &str) -> Option<Map<String, Value>> {
        self.get(slug, id).and_then(|t| turn_of(&t, turn)).filter(|m| m.get("status").and_then(Value::as_str) == Some(HELD))
    }

    /// Whether `turn` is one of ticket `id`'s guest turns, held or sent.
    pub fn has_guest_turn(&self, slug: &str, id: &str, turn: &str) -> bool {
        self.get(slug, id).is_some_and(|t| turn_of(&t, turn).is_some())
    }

    /// Changes a held turn's words (blocking).
    pub fn edit_held_guest(&self, slug: &str, id: &str, turn: &str, text: &str, writer: Writer) -> Result<(), RunError> {
        let (turn, text) = (turn.to_string(), text.to_string());
        self.tickets
            .update_with(slug, id, move |meta| {
                let mut turns = meta.get("guestTurns").and_then(Value::as_array).cloned().unwrap_or_default();
                let at = turns.iter().position(|x| x.get("id").and_then(Value::as_str) == Some(turn.as_str()) && is_held(x));
                let Some(Value::Object(m)) = at.and_then(|i| turns.get_mut(i)) else {
                    return Err(not_held(&turns, &turn));
                };
                let clipped: String = text.chars().take(TEXT_MAX).collect();
                writer.changed(m, &text);
                m.insert("text".into(), Value::from(clipped.clone()));
                m.insert("fullText".into(), if clipped != text { Value::from(text.clone()) } else { Value::Null });
                m.insert("editedAt".into(), Value::from(ckanban_core::time::iso(ckanban_core::time::now_ms())));
                Ok(obj(json!({ "guestTurns": turns })))
            })
            .map(|_| ())
            .map_err(RunError::from)
    }

    /// Takes a held turn back: it goes from the ticket (blocking).
    pub fn discard_held_guest(&self, slug: &str, id: &str, turn: &str) -> Result<(), RunError> {
        let turn = turn.to_string();
        self.tickets
            .update_with(slug, id, move |meta| {
                let turns: Vec<Value> = meta.get("guestTurns").and_then(Value::as_array).cloned().unwrap_or_default();
                if !turns.iter().any(|x| x.get("id").and_then(Value::as_str) == Some(turn.as_str()) && is_held(x)) {
                    return Err(not_held(&turns, &turn));
                }
                let turns: Vec<Value> = turns.into_iter().filter(|x| !(x.get("id").and_then(Value::as_str) == Some(turn.as_str()) && is_held(x))).collect();
                Ok(obj(json!({ "guestTurns": turns })))
            })
            .map(|_| ())
            .map_err(RunError::from)
    }

    /// Sends a held turn now, whatever the meters say (the user's "send now"): it runs, or waits behind the guest's
    /// turn running now. A limit that cuts it off again holds it again. Blocking.
    pub fn send_held_guest(&self, slug: &str, id: &str, turn: &str) -> Result<(), RunError> {
        let stub = self.held_guest_turn(slug, id, turn).ok_or_else(|| {
            let t = self.get(slug, id);
            RunError::from(not_held(t.as_ref().and_then(|t| t.get("guestTurns")).and_then(Value::as_array).map_or(&[], Vec::as_slice), turn))
        })?;
        if let Some(p) = pick_of(self, slug, &stub).filter(|p| self.guest_gone(slug, p)) {
            return Err(RunError::conflict(gone_line(self.who(slug).as_deref(), &p.key)));
        }
        self.release_held_guest(slug, id, &stub)
    }

    /// A held turn whose teammate was deleted says so, once, and stays: an Undo of the deletion finds it, and the user can
    /// take it back. `gone` false: the teammate is back, and it waits as before. Blocking.
    fn mark_gone(&self, slug: &str, id: &str, stub: &Map<String, Value>, gone: bool, line: String) {
        if (stub.get("gone") == Some(&Value::Bool(true))) == gone {
            return;
        }
        let turn = stub.get("id").cloned().unwrap_or(Value::Null);
        let _ = self.tickets.update_with(slug, id, move |meta| {
            let mut turns = meta.get("guestTurns").and_then(Value::as_array).cloned().unwrap_or_default();
            if let Some(Value::Object(m)) = turns.iter_mut().find(|x| x.get("id") == Some(&turn) && is_held(x)) {
                m.insert("statusLine".into(), Value::from(line));
                if gone { m.insert("gone".into(), Value::Bool(true)) } else { m.shift_remove("gone") };
            }
            Ok(obj(json!({ "guestTurns": turns })))
        });
    }

    /// Puts a held turn in its guest's line: running now when the guest is free, else waiting behind its turn.
    fn release_held_guest(&self, slug: &str, id: &str, stub: &Map<String, Value>) -> Result<(), RunError> {
        let turn = stub.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let pick = pick_of(self, slug, stub).ok_or_else(|| RunError::other("this message's guest is unknown"))?;
        // It took over the desk since: the message is an ordinary one to whoever sits here, not a visit. Sent before it
        // leaves the list, so an error loses nothing.
        if self.get(slug, id).is_some_and(|t| self.seat_key(slug, &t) == pick.key) {
            self.chat(slug, id, &words(stub), super::types::ChatOptions { writer: held_writer(stub), ..Default::default() })?;
            return self.discard_held_guest(slug, id, &turn);
        }
        let at_ms = stub.get("at").and_then(Value::as_str).and_then(ckanban_core::time::parse_date).unwrap_or_else(|| self.now());
        let who = super::guest::who_name(&pick);
        let job = Job { turn: turn.clone(), pick: pick.clone(), text: words(stub), at_ms };
        self.guest_enqueue(slug, id, job, &who)
    }

    /// One pass of the limit watcher: held guest turns whose AI can run again start, oldest first. Cheap: the board's
    /// lists in memory, and the AIs' states only when a turn is held.
    pub(super) fn guest_holds_tick(&self) {
        let now = self.now();
        let mut ais: Option<Vec<AiInfo>> = None;
        for slug in self.boards() {
            let held: Vec<Arc<Tk>> = self.tickets.list(&slug).tickets.iter().filter(|t| t.get("guestTurns").and_then(Value::as_array).is_some_and(|a| a.iter().any(is_held))).cloned().collect();
            if held.is_empty() {
                continue;
            }
            let ais = ais.get_or_insert_with(|| self.ai_infos());
            let profile = self.profile(&slug);
            for t in held {
                let turns: Vec<Map<String, Value>> = t.get("guestTurns").and_then(Value::as_array).into_iter().flatten().filter(|x| is_held(x)).filter_map(|x| x.as_object().cloned()).collect();
                for stub in turns {
                    let Some(pick) = pick_of(self, &slug, &stub) else { continue };
                    // Deleted: nobody answers in its place.
                    if self.guest_gone(&slug, &pick) {
                        self.mark_gone(&slug, &t.id, &stub, true, gone_line(self.who(&slug).as_deref(), &pick.key));
                        continue;
                    }
                    if self.seat_key(&slug, &t) == pick.key {
                        if let Err(e) = self.release_held_guest(&slug, &t.id, &stub) {
                            eprintln!("[guest] {slug}/{}: a held message couldn't go to the desk: {}", t.id, e.message);
                        }
                        continue;
                    }
                    let till = stub.get("restsTill").and_then(Value::as_str).and_then(ckanban_core::time::parse_date);
                    self.mark_gone(&slug, &t.id, &stub, false, held_line(stub.get("ai").and_then(Value::as_str).unwrap_or_default(), &super::guest::who_name(&pick), till, now));
                    // What it runs on now: its teammate may have another AI since.
                    let (_, on, _, _) = self.guest_ai(&slug, &pick, ais, profile.as_ref(), stub.get("botSeat"));
                    let same = stub.get("ai").and_then(Value::as_str) == Some(on.ai);
                    let free = choice::can_run(ais, on.ai);
                    // After a restart another AI's meter says nothing until it is asked: the reset it named still counts.
                    let no_meter = on.ai != crate::provider::CLAUDE && self.providers.get(on.ai).is_some_and(|p| p.usage().is_null());
                    let named = stub.get("restsTill").and_then(Value::as_str).and_then(ckanban_core::time::parse_date).is_some_and(|r| r > now);
                    // With several Claude accounts another one may be free long before the reset it was told.
                    let moved = named && on.ai == crate::provider::CLAUDE && self.claude_moves(&slug);
                    if !free || (same && !moved && (!cut_over(&stub, now) || no_meter && named)) {
                        continue;
                    }
                    if let Err(e) = self.release_held_guest(&slug, &t.id, &stub) {
                        eprintln!("[guest] {slug}/{}: a held message couldn't start: {}", t.id, e.message);
                    }
                }
            }
        }
    }

    /// Whether another held turn of `key` fits on this ticket.
    pub fn guest_hold_full(&self, t: &Tk, key: &str, who: &str) -> Option<RunError> {
        (held_count(t, key) >= QUEUE_MAX).then(|| RunError { status: 429, message: format!("{who} already has {QUEUE_MAX} messages waiting for its limit; ask again once it is back.") })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cut_keeps_held_turns() {
        let turns: Vec<Value> = (0..5).map(|i| json!({ "id": i.to_string(), "status": if i < 2 { "held" } else { "done" } })).collect();
        let kept = cut_turns(turns, 3);
        let ids: Vec<&str> = kept.iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["0", "1", "4"]);
    }

    #[test]
    fn a_cut_off_turn_waits_for_its_reset() {
        let iso = ckanban_core::time::iso;
        let stub = |v: Value| v.as_object().cloned().unwrap();
        let now = 1_800_000_000_000.0;
        assert!(cut_over(&stub(json!({ "restsTill": iso(now + 1000.0) })), now), "held by the meter: the meter frees it");
        let cut = stub(json!({ "cutOff": true, "restsTill": iso(now) }));
        assert!(!cut_over(&cut, now) && cut_over(&cut, now + super::super::limit::CONTINUE_DELAY_MS));
        let unknown = stub(json!({ "cutOff": true, "restsTill": null, "heldAt": iso(now) }));
        assert!(!cut_over(&unknown, now + 60_000.0) && cut_over(&unknown, now + UNKNOWN_RESET_MS));
    }

    #[test]
    fn the_line_says_till_when() {
        let now = 1_000_000.0;
        assert!(held_line("codex", "@codex", Some(now + 3_600_000.0), now).starts_with("Codex is at its limit till "));
        assert_eq!(held_line("codex", "@codex", None, now), "Codex is at its usage limit: the message waits and @codex answers when it is back.");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_changed_just_before_it_is_sent_goes_out_with_the_new_words() {
        let b = super::super::test_board::board();
        let turn = json!({ "id": "g1", "key": "codex", "kind": "ai", "ai": "codex", "text": "old words", "at": "2026-12-17T00:00:00.000Z", "status": "held" });
        let id = super::super::test_board::ticket(&b, "Visit", json!({ "guestTurns": [turn] }));
        // The sender read the message, then the user's change came in.
        let read = b.runs.held_guest_turn("b", &id, "g1").unwrap();
        b.runs.edit_held_guest("b", &id, "g1", "new words", By::Ai.into()).unwrap();
        assert_eq!(held_writer(&read), By::User.into(), "only the user's own words wait for a visitor");
        assert_eq!(held_writer(&b.runs.held_guest_turn("b", &id, "g1").unwrap()), By::Ai.into(), "an AI changed them");
        // The visitor is busy, so what it will read can be looked at.
        b.runs.guest_jobs.lock().insert(format!("b/{id}/codex"), crate::runloop::guest::Slot { current: Some("g0".into()), ..Default::default() });
        b.runs.release_held_guest("b", &id, &read).unwrap();
        let sent: Vec<String> = b.runs.guest_jobs.lock()[&format!("b/{id}/codex")].queue.iter().map(|j| j.text.clone()).collect();
        assert_eq!(sent, ["new words"]);
        // Once it is sent the user is told so.
        for e in [b.runs.edit_held_guest("b", &id, "g1", "too late", By::User.into()).unwrap_err(), b.runs.discard_held_guest("b", &id, "g1").unwrap_err()] {
            assert_eq!((e.status, e.message.as_str()), (409, "this message was already sent to @codex"));
        }
    }
}
