//! The message queue (`src/board/board-queue.ts`): steering a live run, messages Claude hasn't read yet, sending,
//! editing and discarding a held message, a repeated form answer, and the Planning interview's start.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{ActiveRun, RunError, RunLoop, corrupt, msg_id, msg_state, now_iso, obj, queued_of, ts};
use super::rules;
use super::types::ChatOptions;
use super::writer::Writer;
use crate::index::ticket::Tk;
use crate::quickchat::text::localize_attachments;
use crate::runs::js;

/// The ticket's outside-session marks (`outsideIn`).
fn marks_of(meta: &Map<String, Value>) -> Vec<Value> {
    meta.get("outsideIn").and_then(Value::as_array).cloned().unwrap_or_default()
}

/// The marks after outside-session messages left the queue (read by Claude, or Send/Discard, which then rewrite the
/// mark themselves): each one's `out` is now, so the chat page's wait counts from then. None when none of `gone` came
/// from outside the board.
fn left_queue(meta: &Map<String, Value>, gone: &[Value]) -> Option<Value> {
    let ids: Vec<&str> = gone.iter().filter(|m| m.get("outside").is_some()).filter_map(|m| m.get("id").and_then(Value::as_str)).collect();
    if ids.is_empty() {
        return None;
    }
    let now = now_iso();
    let list: Vec<Value> = marks_of(meta)
        .into_iter()
        .map(|mut x| {
            if x.get("qid").and_then(Value::as_str).is_some_and(|q| ids.contains(&q)) && let Some(o) = x.as_object_mut() {
                o.insert("out".into(), json!(now));
            }
            x
        })
        .collect();
    Some(Value::Array(list))
}

/// What the user changes in a waiting message they also change in the ones Undo would put back (`deskUndo.queued`), so an
/// undone carry on never brings back a message they took back, or its old words. None: nothing to undo here.
pub(super) fn in_undo(meta: &Map<String, Value>, change: impl Fn(&mut Vec<Value>)) -> Option<(String, Value)> {
    let mut undo = meta.get(crate::index::desk::UNDO)?.as_object()?.clone();
    change(undo.get_mut("queued")?.as_array_mut()?);
    Some((crate::index::desk::UNDO.to_string(), Value::Object(undo)))
}

pub(super) fn start_turn(msg: &Map<String, Value>) -> Option<bool> {
    (crate::index::desk::of_user(msg) && !msg.contains_key("slash") && !js::truthy(msg.get("nudge"))
        && !js::truthy(msg.get("boardResume")))
        .then(|| super::wiring::explicit_start(msg.get("text").and_then(Value::as_str).unwrap_or("")))
}

/// The user's own message, not a command and not the board's words to carry on (`Chat::carries_on`).
fn typed_by_user(msg: &Map<String, Value>) -> bool {
    crate::index::desk::of_user(msg) && !["slash", "nudge", "carriesOn", "boardResume"].iter().any(|k| js::truthy(msg.get(*k)))
}

impl RunLoop {
    /// `waiting`: messages Claude has not read yet.
    pub fn waiting(&self, slug: &str, id: &str) -> Vec<Map<String, Value>> {
        self.get(slug, id).map(|t| queued_of(&t).into_iter().filter(|m| msg_state(m) == "queued").collect()).unwrap_or_default()
    }

    /// `dropQueued`.
    pub fn drop_queued(&self, slug: &str, id: &str, ids: &[String]) -> Option<Arc<Tk>> {
        self.drop_queued_with(slug, id, ids, |_| None)
    }

    /// `drop_queued`, with more fields for the same write.
    fn drop_queued_with(&self, slug: &str, id: &str, ids: &[String], more: impl Fn(&Map<String, Value>) -> Option<(String, Value)> + Send + Sync + 'static) -> Option<Arc<Tk>> {
        let ids: Vec<String> = ids.to_vec();
        self.tickets
            .update_with(slug, id, move |meta| {
                let (q, gone): (Vec<Value>, Vec<Value>) =
                    meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default().into_iter().partition(|m| !ids.iter().any(|i| m.get("id").and_then(Value::as_str) == Some(i)));
                let mut p = obj(json!({ "queued": q }));
                if let Some(marks) = left_queue(meta, &gone) {
                    p.insert("outsideIn".into(), marks);
                }
                p.extend(more(meta));
                Ok(p)
            })
            .ok()
    }

    /// `steer`: hand a queued message to the live claude process; false when there is none to take it yet.
    pub(super) fn steer(&self, run: &Arc<ActiveRun>, msg: &Map<String, Value>) -> bool {
        let id = msg_id(msg).to_string();
        let turn = start_turn(msg);
        if turn == Some(false) {
            let _decision = self.decide.lock();
            let token = {
                let mut st = run.st.lock();
                if st.latest_user_turn.as_ref().is_none_or(|last| last == &id) && st.prompt_msg_id.as_ref() != Some(&id) {
                    st.latest_user_turn = Some(id.clone());
                    st.withdraw_start()
                } else { Value::Null }
            };
            self.clear_start(&run.slug, &run.id, &token);
        }
        let b = |k: &str| js::truthy(msg.get(k));
        let slash = msg.get("slash").and_then(Value::as_str).map(str::to_string);
        let text_in = msg.get("text").and_then(Value::as_str).unwrap_or("");
        let dir = self.root.join("attachments");
        let handle = {
            let st = run.st.lock();
            if st.in_flight.iter().any(|(m, _)| *m == id) || st.prompt_msg_id.as_deref() == Some(&id) {
                return true;
            }
            st.handle.clone()
        };
        let text = if slash.is_some() {
            crate::quickchat::text::localize_urls(text_in, &dir)
        } else if b("peer") || b("hostWake") || b("followUp") {
            localize_attachments(text_in, &dir)
        } else {
            let mut x = crate::prompts::chat::steer_prompt(text_in);
            if b("fromPlanner") && let Some(t) = self.get(&run.slug, &run.id) {
                x.push_str(&self.form_open_note(&run.slug, &t, text_in));
            }
            localize_attachments(&x, &dir)
        };
        let Some(h) = handle else { return false };
        // The user's own message carries what chat guests answered since this AI last heard from them (once).
        let user_msg = slash.is_none() && !b("peer") && !b("hostWake") && !b("followUp") && !b("fromPlanner") && !b("nudge");
        let sent: HashSet<String> = run.st.lock().guest_notes.iter().flat_map(|(_, ids)| ids.iter().cloned()).collect();
        let guests = if user_msg { self.guest_notes(&run.slug, &run.id, &sent) } else { None };
        let text = match &guests {
            Some((note, _)) => format!("{text}\n\n{note}"),
            None => text,
        };
        let _decision = self.decide.lock();
        // Known as sent before it goes out, so its echo (`delivered`) always finds it.
        if let Some((_, ids)) = &guests {
            run.st.lock().guest_notes.push((Some(id.clone()), ids.clone()));
        }
        run.st.lock().sent.steer(&text, super::writer::Writer::of(msg));
        if !h.send(&text, slash.as_deref() == Some("local")) {
            run.st.lock().sent.not_sent(&text);
            run.st.lock().guest_notes.retain(|(m, _)| m.as_deref() != Some(id.as_str()));
            return false;
        }
        let latest = run.st.lock().latest_user_turn.as_ref().is_none_or(|last| last == &id);
        // A fresh explicit steer may approve an edit that retired the earlier request.
        let saved = if latest && turn == Some(true) { self.get(&run.slug, &run.id) } else { None };
        if slash.as_deref() == Some("local") {
            self.drop_queued(&run.slug, &run.id, &[id]);
        } else {
            run.st.lock().in_flight.push((id, text));
        }
        // Not the board's own words to carry on (`Chat::carries_on`).
        let typed = typed_by_user(msg);
        let mut st = run.st.lock();
        if !b("peer") && !b("fromPlanner") && !b("hostWake") && !b("followUp") && slash.is_none() {
            st.user_steered = true;
            st.user_asked |= typed;
            if latest && let Some(start) = turn {
                if start && saved.is_some_and(|t| t.get("startRequested") != Some(&st.start_request)) {
                    st.withdraw_start();
                }
                st.steer_starts_work = start;
            }
        }
        true
    }

    /// `delivered`: Claude echoed a user message back: it has read it, so it leaves the queue, and the chat guests'
    /// answers it carried count as delivered.
    pub(super) fn delivered(&self, run: &Arc<ActiveRun>, text: &str) {
        let (msg, notes, steered) = {
            let mut st = run.st.lock();
            let (msg, carrier) = match st.in_flight.iter().position(|(_, sent)| sent == text) {
                Some(i) => {
                    let m = st.in_flight.remove(i).0;
                    (Some(m.clone()), Some(m))
                }
                None => (st.prompt_msg_id.take(), None),
            };
            let (read, left): (Vec<_>, Vec<_>) = std::mem::take(&mut st.guest_notes).into_iter().partition(|(m, _)| *m == carrier);
            st.guest_notes = left;
            (msg, read.into_iter().flat_map(|(_, ids)| ids).collect::<Vec<String>>(), carrier.is_some())
        };
        if !notes.is_empty() {
            self.mark_guest_notes(&run.slug, &run.id, &notes);
        }
        if let Some(m) = msg {
            // Sent into this run (the message that started it closes the form by itself).
            if steered
                && let Some(x) = self.get(&run.slug, &run.id).and_then(|t| queued_of(&t).into_iter().find(|x| msg_id(x) == m))
                && let Some(form) = x.get("closesForm").and_then(Value::as_str)
            {
                self.form_answered(&run.slug, &run.id, form, x.get("from"));
            }
            // Read, so a run that carries this one on keeps it. One it never read goes out again by itself.
            if self.get(&run.slug, &run.id).is_some_and(|t| queued_of(&t).iter().any(|x| msg_id(x) == m && typed_by_user(x))) {
                self.save_asked(&run.slug, &run.id, true);
            }
            self.drop_queued(&run.slug, &run.id, &[m]);
        }
    }

    /// `held`: a queued message the user can still change.
    pub fn held(&self, slug: &str, id: &str, msg: &str) -> Result<Map<String, Value>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other("message not found"))?;
        let m = queued_of(&t).into_iter().find(|m| msg_id(m) == msg).ok_or_else(|| RunError::other("message not found"))?;
        // Left for the user, or waiting for a resting teammate who hasn't read it.
        if matches!(msg_state(&m), "unsent" | "held") {
            return Ok(m);
        }
        if js::truthy(m.get("peer")) || self.is_running(slug, id) {
            return Err(RunError::conflict("message is already on its way"));
        }
        Ok(m)
    }

    /// `sendQueued`: a message left unsent by Stop, sent as if the user typed it now. A message waiting for the end
    /// of the turn of an AI that can't steer (Gemini, Grok): Send now ends that turn early, so it goes next.
    pub fn send_queued(&self, slug: &str, id: &str, msg: &str) -> Result<Arc<Tk>, RunError> {
        // Found and dropped in one step: a second click finds it gone, so it goes out once.
        let g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other("message not found"))?;
        let m = queued_of(&t).into_iter().find(|m| msg_id(m) == msg).ok_or_else(|| RunError::other("message not found"))?;
        if msg_state(&m) == "queued" && let Some(run) = self.run_of(slug, id) {
            let steers = self.run_provider(slug, id).map(|p| p.capabilities().steer).unwrap_or(true);
            let handle = run.st.lock().handle.clone();
            if let (false, Some(h)) = (steers, handle) {
                h.interrupt();
                self.note(slug, id, "Send now: ended the current turn early so your message goes next.");
                return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
            }
        }
        // Waiting for a resting teammate: send it now anyway, as try now does, with this one first.
        if msg_state(&m) == "held" {
            drop(g);
            return self.send_held(slug, id, msg);
        }
        if msg_state(&m) != "unsent" {
            return Err(RunError::conflict("message is already on its way"));
        }
        self.drop_queued(slug, id, &[msg.to_string()]).ok_or_else(|| RunError::other("message not found"))?;
        drop(g);
        let text = m.get("text").and_then(Value::as_str).unwrap_or("").to_string();
        let mut opts = ChatOptions::of_message(&m);
        if m.contains_key("outside") {
            // Sent again from outside the board: it keeps its id, and its mark starts over now (before the message
            // is written, as in the chat route), so the chat page waits for it again.
            opts.msg_id = Some(msg.to_string());
            let q = msg.to_string();
            let at = now_iso();
            let _ = self.tickets.update_with(slug, id, move |meta| {
                let list: Vec<Value> = marks_of(meta)
                    .into_iter()
                    .map(|mut x| {
                        if x.get("qid").and_then(Value::as_str) == Some(q.as_str()) && let Some(o) = x.as_object_mut() {
                            o.insert("at".into(), json!(at));
                            o.remove("out");
                        }
                        x
                    })
                    .collect();
                Ok(obj(json!({ "outsideIn": list })))
            });
        }
        let sent = self.chat(slug, id, &text, opts);
        if sent.is_err() {
            // It didn't go out (a rewind, a run that is stopping): it stays the user's to send.
            let _ = self.tickets.update_with(slug, id, move |meta| {
                let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
                if !q.iter().any(|x| x.get("id") == m.get("id")) {
                    q.push(Value::Object(m));
                }
                Ok(obj(json!({ "queued": q })))
            });
        }
        sent
    }

    /// `discardQueued`. Under the board's choice: the rest may end at this moment, and a message is either taken back or
    /// on its way, never both.
    pub fn discard_queued(&self, slug: &str, id: &str, msg: &str) -> Result<Arc<Tk>, RunError> {
        let _g = self.decide.lock();
        let held = self.held(slug, id, msg)?;
        let m = msg.to_string();
        let mut t = self.drop_queued_with(slug, id, &[msg.to_string()], move |meta| in_undo(meta, |q| q.retain(|x| x.get("id").and_then(Value::as_str) != Some(&m)))).ok_or_else(|| RunError::other("message not found"))?;
        // A discarded message from outside the board never reaches the chat: its mark goes too, so it can't label a
        // later message of the user's with the same text.
        if held.contains_key("outside") {
            let m = msg.to_string();
            let out = self.tickets.update_with(slug, id, move |meta| {
                let list: Vec<Value> = marks_of(meta).into_iter().filter(|x| x.get("qid").and_then(Value::as_str) != Some(m.as_str())).collect();
                Ok(obj(json!({ "outsideIn": list })))
            });
            if let Ok(n) = out {
                t = n;
            }
        }
        // The user's last message that waited for a resting teammate is gone: the wait's own rule applies again.
        if !queued_of(&t).iter().any(|m| msg_state(m) == "held" && crate::index::desk::of_user(m))
            && let Some(l) = t.get("limit").and_then(Value::as_object).and_then(crate::index::desk::unhold_limit)
        {
            t = self.patch(slug, id, obj(json!({ "limit": l })))?;
        }
        if t.is("slotWait") && self.waiting(slug, id).is_empty() {
            return Ok(self.tickets.cancel_slot_wait(slug, id)?);
        }
        Ok(t)
    }

    /// `editQueued`: fix a message Claude hasn't received yet; it keeps its place. Under the board's choice, as above.
    pub fn edit_queued(&self, slug: &str, id: &str, msg: &str, text: &str, writer: Writer) -> Result<Arc<Tk>, RunError> {
        if js::trim(text).is_empty() {
            return Err(RunError::other("message is empty"));
        }
        let _g = self.decide.lock();
        self.held(slug, id, msg)?;
        let (m, text) = (msg.to_string(), text.to_string());
        Ok(self.tickets.update_with(slug, id, move |meta| {
            let fix = |q: &mut Vec<Value>| {
                for x in q.iter_mut().filter(|x| x.get("id").and_then(Value::as_str) == Some(&m)) {
                    x["text"] = Value::String(text.clone());
                    // No longer the board's words.
                    if let Some(m) = x.as_object_mut() {
                        writer.clone().changed(m, &text);
                        m.shift_remove("carriesOn");
                    }
                }
            };
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            fix(&mut q);
            let mut p = obj(json!({ "queued": q }));
            p.extend(in_undo(meta, fix));
            Ok(p)
        })?)
    }

    /// `repeatedAnswer`: the same form answer twice within a short time is sent once. One a failed start left in the
    /// queue, with nothing that will take it, is no repeat: it goes, and the one sent now takes its place.
    pub(super) fn repeated_answer(&self, slug: &str, id: &str, t: &Tk, text: &str, opts: &ChatOptions) -> bool {
        if opts.peer || opts.host_wake || opts.follow_up || opts.from_planner || !text.starts_with(rules::ANSWER_PREFIX) {
            return false;
        }
        let key = RunLoop::key(slug, id);
        let now = self.now();
        let norm = js::trim(text).to_string();
        let waits: Vec<_> = queued_of(t).into_iter().filter(|m| matches!(msg_state(m), "queued" | "held") && m.get("text").and_then(Value::as_str).map(js::trim) == Some(norm.as_str())).collect();
        let taken = self.is_running(slug, id) || self.restart_pending() || t.is("slotWait") || waits.iter().any(|m| msg_state(m) == "held");
        let mut st = self.state.lock();
        st.recent_answers.retain(|_, (_, at)| now - *at < rules::ANSWER_REPEAT_MS);
        let recent = st.recent_answers.get(&key).is_some_and(|(t, _)| *t == norm);
        if recent || (taken && !waits.is_empty()) {
            eprintln!("board: {slug}/{id}: the same form answer came again within {}s; sent once", rules::ANSWER_REPEAT_MS / 1000.0);
            return true;
        }
        st.recent_answers.insert(key, (norm, now));
        drop(st);
        if !waits.is_empty() {
            let ids: Vec<String> = waits.iter().map(|m| msg_id(m).to_string()).collect();
            self.drop_queued(slug, id, &ids);
        }
        false
    }

    /// `autoRefine`: entering Planning starts the interview once, without a click.
    pub fn auto_refine(&self, slug: &str, id: &str) {
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        if t.status != "planning" || t.is("refineStarted") || self.is_running(slug, id) || self.shutting_down() || corrupt(&t) {
            return;
        }
        if t.is("workdir") || (t.is("sessionStarted") && ts(&t, "sessionId").is_some_and(|s| self.session_exists(s))) {
            return;
        }
        if self.restart_pending() {
            let mut p = obj(json!({ "refineStarted": true, "interrupted": { "at": now_iso(), "mode": "refine", "prompt": { "text": "" }, "held": true } }));
            p.extend(self.conversation_mark(slug, &t));
            self.patch_quiet(slug, id, p);
            return;
        }
        let chat = super::types::Chat { text: String::new(), mode: "refine".into(), writer: super::writer::By::Board.into(), ..Default::default() };
        self.start(slug, id, Some(chat), None);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::writer::{By, Writer};

    /// Take back and Edit while the board decides: the rest ends at this very moment and takes the message along.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_is_changed_or_taken_back_only_before_it_is_on_its_way() {
        let b = super::super::test_board::board();
        for edit in [false, true] {
            let q = json!([{ "id": "q1", "text": "old words", "at": "2026-12-17T00:00:00.000Z", "state": "held" }]);
            let id = super::super::test_board::ticket(&b, "Rests", json!({ "queued": q }));
            let going = b.runs.decide.lock();
            let (runs, i) = (b.runs.clone(), id.clone());
            let click = std::thread::spawn(move || if edit { runs.edit_queued("b", &i, "q1", "new words", Writer::default()) } else { runs.discard_queued("b", &i, "q1") }.map(|_| ()).map_err(|e| e.message));
            std::thread::sleep(std::time::Duration::from_millis(200));
            // `go_on` has read the message and hands it to the run now.
            b.runs.drop_queued("b", &id, &["q1".to_string()]);
            drop(going);
            assert_eq!(click.join().unwrap(), Err("message not found".to_string()), "edit: {edit}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_changed_message_is_whoever_changed_its() {
        let b = super::super::test_board::board();
        let q = json!([{ "id": "q1", "text": "My comments: too big", "at": "2026-12-17T00:00:00.000Z", "state": "held", "by": "user", "typed": "too big" }]);
        let id = super::super::test_board::ticket(&b, "Rests", json!({ "queued": q }));
        let edit = |text: &str, by: By| {
            let t = b.runs.edit_queued("b", &id, "q1", text, by.into()).unwrap();
            Writer::of(t.get("queued").unwrap()[0].as_object().unwrap())
        };
        let part = Writer { by: By::User, typed: Some("too big".into()) };
        assert_eq!(edit("My comments: too big!", By::User), part, "the page's own words around them stay the page's");
        assert_eq!(edit("Do it another way", By::Ai), By::Ai.into());
        assert_eq!(edit("Use blue", By::User), By::User.into());
    }
}
