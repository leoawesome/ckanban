//! The message queue (`src/board/board-queue.ts`): steering a live run, messages Claude hasn't read yet, sending,
//! editing and discarding a held message, a repeated form answer, and the Planning interview's start.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{ActiveRun, RunError, RunLoop, corrupt, msg_id, msg_state, now_iso, obj, queued_of, ts};
use super::rules;
use super::types::ChatOptions;
use crate::index::ticket::Tk;
use crate::quickchat::text::localize_attachments;
use crate::runs::js;

/// Scheduling only, as `needs_team_turn`: the user asks to remember or forget something, which only a reply to their
/// own message may do.
fn needs_memory_turn(text: &str) -> bool {
    static ASKS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b(?:remember\s+(?:that|this|it|to)|remember[:,]|forget\s+(?:that|this|the\s+(?:rule|fact|line))|(?:save|add|put|keep)\b[^.!?\n]{0,60}\b(?:memory|as\s+a\s+(?:rule|fact))\b)").expect("memory request")
    });
    ASKS.is_match(text)
}

/// Scheduling only. A possible Team request or approval needs a fresh user turn
/// to discover the tools. Ordinary corrections can still interrupt ongoing work.
/// No message text can grant a pass or elevate a running process.
fn needs_team_turn(text: &str, draft: &str) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;
    // Match a request and its object together. Code references such as @media,
    // @types/node and changes to the Team UI are ordinary steering.
    static REQUEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
        r"(?ix)\b(?:hire\s+(?:a|an|the)\s+(?:[\w-]+\s+){0,4}reviewer\b|",
        r"(?:create|add|save|hire|make|edit|rename|delete|remove|update|assign|give|change|set)\s+",
        r"(?:(?:only|just|the|a|an|new|first|second|my|our|both|two|another)\s+)*",
        r"(?:teammates?|agents?|reviewers?)\b|",
        r"(?:rename|delete|remove|edit|update|assign|give)\s+@[\w-]+(?:\s|$))"
    )).unwrap());
    static APPROVAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(
        r"(?ix)^(?:yes|sí|approved|go\ ahead|do\ it|sure|go\ for\ it|only|just)(?:[,\s]+(?:please|both|the|first|second|one|ones|all|of|them|two|only|just|create|save|it|do|reviewer|teammates?))*[.!]*$"
    ).unwrap());
    let message = text.trim();
    let lower = message.to_lowercase();
    if lower.split(|c: char| !c.is_alphanumeric()).any(|w| matches!(w, "stop" | "never" | "not" | "don" | "dont" | "nothing")) {
        return false;
    }
    if APPROVAL.is_match(message) { return true; }
    if ["teammate card", "teammates list", "teammate button", "teammate page"].iter().any(|s| lower.contains(s)) {
        return false;
    }
    if REQUEST.is_match(message) { return true; }
    // A partial answer can name a proposed role without repeating "teammate".
    let tail = &draft[draft.ceil_char_boundary(draft.len().saturating_sub(2048))..];
    let tail = tail.to_lowercase();
    (tail.contains("teammate") || tail.contains("hire "))
        && ["only ", "just ", "yes, ", "save ", "go with "].iter().any(|p| lower.starts_with(p))
}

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
fn in_undo(meta: &Map<String, Value>, change: impl Fn(&mut Vec<Value>)) -> Option<(String, Value)> {
    let mut undo = meta.get(crate::index::desk::UNDO)?.as_object()?.clone();
    change(undo.get_mut("queued")?.as_array_mut()?);
    Some((crate::index::desk::UNDO.to_string(), Value::Object(undo)))
}

pub(super) fn start_turn(msg: &Map<String, Value>) -> Option<bool> {
    (crate::index::desk::of_user(msg) && !msg.contains_key("slash") && !js::truthy(msg.get("nudge"))
        && !js::truthy(msg.get("boardResume")))
        .then(|| super::wiring::explicit_start(msg.get("text").and_then(Value::as_str).unwrap_or("")))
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
            // Keep messages from other callers out of a privileged reply.
            // The queue starts a fresh turn with its own identity in drain_queue.
            let privileged = st.chat.as_ref().is_some_and(|c| c.team_chat);
            if privileged != b("teamChat") && (privileged || needs_team_turn(text_in, &st.draft) || needs_memory_turn(text_in)) {
                return false;
            }
            // A reply to a ready reply can't change the memory: what the user typed since starts one that can.
            if b("typed") && !st.chat.as_ref().is_some_and(|c| c.typed) && needs_memory_turn(text_in) {
                return false;
            }
            st.handle.clone()
        };
        let text = if slash.is_some() {
            crate::quickchat::text::localize_urls(text_in, &dir)
        } else if b("peer") || b("hostWake") || b("followUp") {
            localize_attachments(text_in, &dir)
        } else {
            localize_attachments(&crate::prompts::chat::steer_prompt(text_in), &dir)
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
        if !h.send(&text, slash.as_deref() == Some("local")) {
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
        let mut st = run.st.lock();
        if !b("peer") && !b("fromPlanner") && !b("hostWake") && !b("followUp") && slash.is_none() {
            st.user_steered = true;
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
        let (msg, notes) = {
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
            (msg, read.into_iter().flat_map(|(_, ids)| ids).collect::<Vec<String>>())
        };
        if !notes.is_empty() {
            self.mark_guest_notes(&run.slug, &run.id, &notes);
        }
        if let Some(m) = msg {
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
    pub fn edit_queued(&self, slug: &str, id: &str, msg: &str, text: &str) -> Result<Arc<Tk>, RunError> {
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
                }
            };
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            fix(&mut q);
            let mut p = obj(json!({ "queued": q }));
            p.extend(in_undo(meta, fix));
            Ok(p)
        })?)
    }

    /// `repeatedAnswer`: the same form answer twice within a short time is sent once.
    pub(super) fn repeated_answer(&self, slug: &str, id: &str, t: &Tk, text: &str, opts: &ChatOptions) -> bool {
        if opts.peer || opts.host_wake || opts.follow_up || opts.from_planner || !text.starts_with(rules::ANSWER_PREFIX) {
            return false;
        }
        let key = RunLoop::key(slug, id);
        let now = self.now();
        let norm = js::trim(text).to_string();
        let mut st = self.state.lock();
        st.recent_answers.retain(|_, (_, at)| now - *at < rules::ANSWER_REPEAT_MS);
        let recent = st.recent_answers.get(&key).is_some_and(|(t, _)| *t == norm);
        if recent || queued_of(t).iter().any(|m| matches!(msg_state(m), "queued" | "held") && m.get("text").and_then(Value::as_str).map(js::trim) == Some(norm.as_str())) {
            eprintln!("board: {slug}/{id}: the same form answer came again within {}s; sent once", rules::ANSWER_REPEAT_MS / 1000.0);
            return true;
        }
        st.recent_answers.insert(key, (norm, now));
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
        let chat = super::types::Chat { text: String::new(), mode: "refine".into(), ..Default::default() };
        self.start(slug, id, Some(chat), None);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::needs_memory_turn;

    /// Asking to remember or forget something starts a turn of its own; talk about memory in the code doesn't.
    #[test]
    fn a_request_to_remember_gets_its_own_turn() {
        for yes in ["Remember that we close at 6", "remember: no dashes", "Please forget the rule about tests", "Save this to the memory", "add it as a fact"] {
            assert!(needs_memory_turn(yes), "{yes}");
        }
        for no in ["Do you remember where we stopped?", "I forget which file", "The memory page looks fine", "Fix the memory leak", "Done?"] {
            assert!(!needs_memory_turn(no), "{no}");
        }
    }

    /// Take back and Edit while the board decides: the rest ends at this very moment and takes the message along.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_is_changed_or_taken_back_only_before_it_is_on_its_way() {
        let b = super::super::test_board::board();
        for edit in [false, true] {
            let q = json!([{ "id": "q1", "text": "old words", "at": "2026-12-17T00:00:00.000Z", "state": "held" }]);
            let id = super::super::test_board::ticket(&b, "Rests", json!({ "queued": q }));
            let going = b.runs.decide.lock();
            let (runs, i) = (b.runs.clone(), id.clone());
            let click = std::thread::spawn(move || if edit { runs.edit_queued("b", &i, "q1", "new words") } else { runs.discard_queued("b", &i, "q1") }.map(|_| ()).map_err(|e| e.message));
            std::thread::sleep(std::time::Duration::from_millis(200));
            // `go_on` has read the message and hands it to the run now.
            b.runs.drop_queued("b", &id, &["q1".to_string()]);
            drop(going);
            assert_eq!(click.join().unwrap(), Err("message not found".to_string()), "edit: {edit}");
        }
    }
}
