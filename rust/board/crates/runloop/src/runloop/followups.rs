//! Follow-ups (`src/board/board-followups.ts`, the watcher of `src/schedules/followup.ts`): Claude comes back to its
//! own ticket later. The time is saved on the ticket; when due, the same conversation is woken.

use std::sync::Arc;

use serde_json::{Value, json};

use super::board::{RunError, RunLoop, obj};
use super::followup_wait::{Ask, parse_ask, words};
use super::followup_waits::Asked;
use super::followup::{FOLLOW_UP_LATE_MS, FOLLOW_UP_NOTE_MAX, FOLLOW_UP_REASON_MAX, follow_up_time, format_at, iso_ms, log_follow_up};
use super::types::ChatOptions;
use crate::families::board::question_end;
use crate::families::plan::ASKED_IN_WORDS;
use crate::index::ticket::Tk;
use crate::runs::js;

/// What `set_follow_up` did.
pub enum FollowSet {
    /// Set; the text is how what it waits for stands now ("" for a follow-up with only a time).
    Set(Arc<Tk>, String),
    /// What it would wait for has happened already, so nothing was set or changed.
    Already(String),
}

/// A follow-up refusal (`FollowUpError`): the routes answer 400.
fn fu(msg: impl Into<String>) -> RunError {
    RunError { status: 400, message: msg.into() }
}

fn iso(ms: f64) -> String {
    ckanban_core::time::iso(ms)
}

impl RunLoop {
    pub(super) fn log_of(t: &Tk) -> Vec<Value> {
        t.get("followUpLog").and_then(Value::as_array).cloned().unwrap_or_default()
    }

    /// `setFollowUp`: when Claude (or the user) wants the conversation woken again; replaces the pending one. `waits`:
    /// what it waits for (`followup_wait::parse_ask`); its time is then the latest moment. Blocking (a pull request is
    /// looked at).
    #[allow(clippy::too_many_arguments)]
    pub fn set_follow_up(&self, slug: &str, id: &str, after: Option<&str>, at: Option<&str>, note: Option<&str>, cancel_on_reply: Option<bool>, waits: Option<&Value>) -> Result<FollowSet, RunError> {
        self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let note = note.map(js::trim).unwrap_or("");
        if note.is_empty() {
            return Err(fu("note is required: why you come back, and what to check then"));
        }
        if js::len16(note) > FOLLOW_UP_NOTE_MAX {
            return Err(fu(format!("note is too long (max {FOLLOW_UP_NOTE_MAX} characters): keep it to why and what to check")));
        }
        let now = self.now();
        let due = follow_up_time(after, at, now).map_err(fu)?;
        let ask = parse_ask(waits).map_err(fu)?;
        // Before the lock below: looking at a pull request takes a moment.
        let looked = match &ask {
            Some(a @ Ask::Pr { .. }) => Some(self.ask_wait(slug, id, a)?),
            _ => None,
        };
        // Two tickets that start to wait for each other at the same moment: the second one sees the first.
        let _g = self.decide.lock();
        let asked = match (&ask, looked) {
            (Some(a), None) => Some(self.ask_wait(slug, id, a)?),
            (_, looked) => looked,
        };
        let (wait, stands) = match asked {
            Some(Asked::Already(e)) => return Ok(FollowSet::Already(format!("{} ({})", e.what, format_at(&e.at)))),
            Some(Asked::Wait(w, stands)) => (Some(w), stands),
            None => (None, String::new()),
        };
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let mut follow = json!({ "dueAt": iso(due), "note": note, "cancelOnReply": cancel_on_reply != Some(false), "setAt": iso(now) });
        let mut entry = json!({ "at": iso(now), "kind": "set", "dueAt": iso(due), "note": note });
        match &wait {
            Some(w) => {
                let what = words(w).unwrap_or_default();
                self.note(slug, id, &format!("Waits for {what}, {} at the latest: {note}", format_at(&iso(due))));
                if let Some(why) = w.get("blind").and_then(Value::as_str) {
                    self.cant_look(slug, id, w, why, &iso(due));
                }
                entry["waited"] = w["kind"].clone();
                entry["waitsFor"] = Value::String(what);
                follow["wait"] = w.clone();
            }
            None => self.note(slug, id, &format!("Follow-up set for {}: {note}", format_at(&iso(due)))),
        }
        let log = log_follow_up(&Self::log_of(&t), entry);
        let t = self.patch(slug, id, obj(json!({ "followUp": follow, "followUpStopped": null, "followUpLog": log })))?;
        Ok(FollowSet::Set(t, stands))
    }

    /// `cancelFollowUp`: by "claude" (cancel_follow_up, with its reason) or "user" (Stop following up).
    pub fn cancel_follow_up(&self, slug: &str, id: &str, by: &str, reason: Option<&str>) -> Result<Arc<Tk>, RunError> {
        // A look at a pull request can't put back the follow-up this takes away.
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let why = reason.map(js::trim).filter(|w| !w.is_empty());
        if by == "claude" && why.is_none() {
            return Err(fu("reason is required: one line on why you stop following up"));
        }
        if let Some(w) = why
            && js::len16(w) > FOLLOW_UP_REASON_MAX
        {
            return Err(fu(format!("reason is too long (max {FOLLOW_UP_REASON_MAX} characters): one line")));
        }
        if by == "user" && !t.is("followUp") {
            return if t.is("followUpStopped") { self.patch(slug, id, obj(json!({ "followUpStopped": null }))) } else { Ok(t) };
        }
        let at = iso(self.now());
        self.note(slug, id, &if by == "user" { "Follow-up stopped by user.".to_string() } else { format!("Stopped following up: {}", why.unwrap_or("")) });
        let mut entry = json!({ "at": at, "kind": "cancelled", "by": by });
        if let Some(w) = why {
            entry["note"] = Value::String(w.into());
        }
        let stopped = if by == "claude" { json!({ "at": at, "reason": why.unwrap_or("") }) } else { Value::Null };
        self.patch(slug, id, obj(json!({ "followUp": null, "followUpStopped": stopped, "followUpLog": log_follow_up(&Self::log_of(&t), entry) })))
    }

    /// The follow-up whose run a usage limit cut off, set again for `due`: the follow-up, `due` and the log with it. None
    /// when the teammate set the next one in that run, or it or the user stopped following up. What it waited for isn't
    /// waited for again (it happened, or its time came): it would wake it before the limit has reset. `event` tells it.
    pub(super) fn follow_up_again(&self, t: &Tk, due: f64) -> Option<(Value, f64, Vec<Value>)> {
        if t.is("followUp") {
            return None;
        }
        let log = Self::log_of(t);
        let at = log.iter().rposition(|e| e["kind"] == "woke")?;
        if log[at + 1..].iter().any(|e| e["kind"] == "cancelled" && e["by"] != "reply") {
            return None;
        }
        let woke = &log[at];
        let mut f = json!({ "dueAt": iso(due), "note": woke["note"], "cancelOnReply": woke["cancelOnReply"] != json!(false), "setAt": iso(self.now()) });
        // As it was first set: the wake tells what the user did since then.
        if woke["setAt"].is_string() {
            f["setAt"] = woke["setAt"].clone();
        }
        if woke["event"].is_string() {
            f["event"] = woke["event"].clone();
        }
        let log = log_follow_up(&log, json!({ "at": iso(self.now()), "kind": "set", "dueAt": iso(due), "note": woke["note"] }));
        Some((f, due, log))
    }

    /// `userReplied`: the user wrote in the ticket chat; a cancel-on-reply follow-up stops.
    pub fn user_replied(&self, slug: &str, id: &str) {
        let _g = self.decide.lock();
        let Some(t) = self.get(slug, id) else { return };
        let Some(f) = t.get("followUp").filter(|f| js::truthy(Some(f))) else { return };
        let at = iso(self.now());
        if !js::truthy(f.get("cancelOnReply")) {
            self.patch_quiet(slug, id, obj(json!({ "followUpLog": log_follow_up(&Self::log_of(&t), json!({ "at": at, "kind": "replied" })) })));
            return;
        }
        self.note(slug, id, "Follow-up cancelled: you replied.");
        let log = log_follow_up(&log_follow_up(&Self::log_of(&t), json!({ "at": at, "kind": "replied" })), json!({ "at": at, "kind": "cancelled", "by": "reply" }));
        self.patch_quiet(slug, id, obj(json!({ "followUp": null, "followUpLog": log })));
    }

    /// `dueFollowUps`: tickets whose follow-up is due (its time came, or what it waits for happened) and that are
    /// free to take it.
    pub fn due_follow_ups(&self, slug: &str) -> Vec<String> {
        let now = self.now();
        let list = self.tickets.list(slug);
        list.tickets
            .iter()
            .filter(|t| {
                let Some(f) = t.get("followUp").filter(|f| js::truthy(Some(f))) else { return false };
                !js::truthy(f.get("missedAt"))
                    && !self.is_running(slug, &t.id)
                    // A main ticket stays In Progress while its tasks work, without a run of its own.
                    && (t.status != "in_progress" || t.main)
                    && !run_coming(t)
                    && !t.is("slotWait")
                    && self.waiting(slug, &t.id).is_empty()
                    // A ticket in Done doesn't wait for a limit: its follow-up is what brings it back (`limit_hit`).
                    && !crate::index::desk::waits_for_limit(t)
                    && !super::board::corrupt(t)
                    // Last: a wait for another ticket looks at that ticket's file.
                    && (f.get("dueAt").and_then(Value::as_str).map(iso_ms).is_some_and(|d| d <= now) || self.wait_event(f).is_some())
            })
            .map(|t| t.id.clone())
            .collect()
    }

    /// `wakeFollowUp`: wake the conversation for its follow-up. manual: the user's Follow up now.
    pub fn wake_follow_up(&self, slug: &str, id: &str, manual: bool) -> Result<Arc<Tk>, RunError> {
        // `auto_fresh` asks for the chat's size under the lock below: read here if the board hasn't since its start (kept
        // from then on), so no transcript is parsed while the lock is held.
        let said = self.get(slug, id).as_deref().and_then(|t| t.s("sessionId")).filter(|s| !s.is_empty()).and_then(|s| self.sessions.summary_now(s));
        // One decision: the button and the watcher can't both wake it.
        let _g = self.decide.lock();
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let Some(f) = t.get("followUp").filter(|f| js::truthy(Some(f))).cloned() else { return Err(fu("this ticket has no follow-up")) };
        if self.is_running(slug, id) || t.is("slotWait") {
            if manual {
                return Err(RunError::conflict("A teammate is working on this ticket; follow up once it has finished"));
            }
            return Ok(t);
        }
        // Looked at again here: the plan may have started its wake since the list was made.
        if !manual && run_coming(&t) {
            return Ok(t);
        }
        let now = self.now();
        let due = f.get("dueAt").and_then(Value::as_str).unwrap_or("").to_string();
        let late = now - iso_ms(&due);
        // What it waited for happened: told as that, also when its time passed meanwhile.
        let event = self.wait_event(&f);
        if !manual && event.is_none() && late > FOLLOW_UP_LATE_MS {
            if js::truthy(f.get("missedAt")) || self.look_first(slug, id, &f) {
                return Ok(t);
            }
            self.note(slug, id, &format!("Missed follow-up: it was due {}, while the computer was asleep or the board was off. Press Follow up now to let your teammate check, or stop it.", format_at(&due)));
            let mut missed = f.clone();
            missed["missedAt"] = Value::String(iso(now));
            let log = log_follow_up(&Self::log_of(&t), json!({ "at": iso(now), "kind": "missed", "dueAt": due }));
            return self.patch(slug, id, obj(json!({ "followUp": missed, "followUpLog": log })));
        }
        let mut pticket = super::prompt::prompt_ticket(&t);
        if let Ok(p) = self.run_provider(slug, id) {
            super::prompt::set_prompt_ai(&mut pticket, &self.root, p.as_ref());
        }
        let text = crate::prompts::chat::follow_up_wake_prompt(&pticket, now, manual, &self.waited(&f, event.as_ref()));
        let log = log_follow_up(&Self::log_of(&t), self.woke_entry(&f, event.as_ref()));
        let mut woke = obj(json!({ "followUp": null, "followUpLog": log }));
        // Tracking only: this follow-up's request is the one time the ticket asks for the user (`tracking_break`).
        if crate::index::attention::tracking_on(&t)
            && let Some(Value::Object(mut tr)) = t.get("tracking").cloned()
        {
            tr.insert("wokeAt".into(), Value::String(iso(now)));
            woke.insert("tracking".into(), Value::Object(tr));
        }
        let kept = question_kept(&t, said.as_ref());
        if kept.as_deref() != t.s(ASKED_IN_WORDS) {
            woke.insert(ASKED_IN_WORDS.into(), kept.map_or(Value::Null, Value::String));
        }
        self.patch(slug, id, woke)?;
        match self.chat(slug, id, &text, ChatOptions { follow_up: true, ..Default::default() }) {
            Ok(t) => Ok(t),
            Err(e) => {
                if let Some(cur) = self.get(slug, id)
                    && !cur.is("followUp")
                {
                    let old = t.get("followUpLog").cloned().unwrap_or_else(|| json!([]));
                    self.patch_quiet(slug, id, obj(json!({ "followUp": f, "followUpLog": old })));
                }
                Err(e)
            }
        }
    }

    /// `followUpCost`: a follow-up run's cost goes on its "woke" log entry.
    pub(super) async fn follow_up_cost(self: &Arc<Self>, slug: &str, id: &str) {
        let Some(t) = self.get(slug, id) else { return };
        if Self::log_of(&t).is_empty() {
            return;
        }
        let file = self.tickets.ticket_dir(slug, id).join("activity.jsonl");
        let digest = self.digests.get(&file).await;
        let me = self.clone();
        let (slug, id) = (slug.to_string(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            let Some(t) = me.get(&slug, &id) else { return };
            let log = Self::log_of(&t);
            if log.is_empty() {
                return;
            }
            let runs = crate::extras::usage::ticket_runs(&digest.run_entries);
            let Some(run) = runs.iter().rev().find(|r| r.kind.as_str() == Some("follow-up")) else { return };
            let Some(i) = log.iter().rposition(|e| e.get("kind").and_then(Value::as_str) == Some("woke")) else { return };
            if log[i].get("costUsd").is_some() {
                return;
            }
            let mut log2 = log.clone();
            log2[i]["run"] = run.run.clone();
            log2[i]["costUsd"] = ckanban_core::jsnum::num((run.cost_usd * 10_000.0).round() / 10_000.0);
            let woke_at = log[i].get("at").and_then(Value::as_str).unwrap_or("");
            let said = t.is("followUp") || t.get("followUpStopped").and_then(|s| s.get("at")).and_then(Value::as_str).is_some_and(|a| a >= woke_at);
            let mut p = obj(json!({ "followUpLog": log2 }));
            if !said {
                p.insert("followUpStopped".into(), json!({ "at": iso(me.now()), "reason": "no next follow-up was set" }));
            }
            me.patch_quiet(&slug, &id, p);
        })
        .await;
    }

    /// One pass of the follow-up watcher (blocking).
    pub fn follow_up_tick(&self) {
        for slug in self.boards() {
            for id in self.due_follow_ups(&slug) {
                if let Err(e) = self.wake_follow_up(&slug, &id, false) {
                    eprintln!("ticket {slug}/{id}: follow-up wake failed: {e}");
                }
            }
        }
    }

    /// `markSeen`: the user opened the ticket (at most one write per 5 minutes unless forced).
    pub fn mark_seen(&self, slug: &str, id: &str, force: bool) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let now = self.now();
        if !force && t.s("seenAt").map(iso_ms).is_some_and(|s| now - s < 5.0 * 60_000.0) {
            return Ok(t);
        }
        self.patch(slug, id, obj(json!({ "seenAt": iso(now) })))
    }
}

/// The question a ticket in Planning still has for the user when a check wakes it (`ASKED_IN_WORDS`): the check's reply comes
/// after it. The one its last reply asked, unless Tracking only was turned on since; else the one kept from an earlier check.
fn question_kept(t: &Tk, s: Option<&Value>) -> Option<String> {
    let kept = t.s(ASKED_IN_WORDS).map(str::to_string);
    if t.status != "planning" || t.tool {
        return kept;
    }
    let last = s.and_then(|s| s.get("lastMessage"));
    let text = |k: &str| last.and_then(|m| m.get(k)).and_then(Value::as_str).unwrap_or("");
    let let_go = crate::index::attention::tracking_on(t) && t.get("tracking").and_then(|x| x.get("since")).and_then(Value::as_str).is_some_and(|since| since > text("at"));
    // An open form stays open by itself. A check that ended with a question may have asked it without a sign of one.
    let form = crate::index::attention::form_waiting(t, s).is_some();
    let ended_asking = t.outcome_is("needs_input") && !crate::index::family::ask_closed(t) && text("role") == "assistant";
    let asked = (crate::index::attention::reply_asks(s) || ended_asking) && !form && !let_go;
    asked.then(|| question_end(&crate::index::ask::without_result(text("text")))).flatten().or(kept)
}

/// A main ticket about to get a run anyway: from Ready, or its plan is waking it (`Families::wake`) or will for an
/// event it holds. Its follow-up waits for that run to end, so it is never woken twice at once.
fn run_coming(t: &Tk) -> bool {
    if !t.main {
        return false;
    }
    if t.status == "ready" {
        return !super::ai_wait::waits_for_ai(t);
    }
    // In Backlog and Done a plan keeps its events without waking the ticket.
    if t.status == "backlog" || t.status == "done" || !matches!(t.plan_state(), Some("running" | "finishing")) {
        return false;
    }
    t.get("plan").is_some_and(|p| js::truthy(p.get("awaiting")) || p.get("inbox").and_then(Value::as_array).is_some_and(|a| !a.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::super::test_board::{Board, board, ticket};
    use super::*;

    const SET: &str = "2026-12-01T10:00:00.000Z";

    fn due(b: &Board, title: &str, fields: Value) -> String {
        // Due a minute ago: late, but far from "missed".
        let at = iso(b.runs.now() - 60_000.0);
        let mut f = obj(json!({ "followUp": { "dueAt": at, "note": "check", "cancelOnReply": false, "setAt": SET } }));
        f.extend(obj(fields));
        ticket(b, title, Value::Object(f))
    }
    fn main_with(plan: Value) -> Value {
        let mut p = json!({ "state": "running", "wakeups": 1, "inbox": [], "seen": {}, "awaiting": null });
        p.as_object_mut().unwrap().extend(obj(plan));
        json!({ "main": true, "status": "in_progress", "outcome": "done", "plan": p })
    }
    fn woke(b: &Board, id: &str) -> usize {
        RunLoop::log_of(&b.runs.get("b", id).unwrap()).iter().filter(|e| e["kind"] == "woke").count()
    }

    // Bug t_20261223_y0zm: a main ticket stays In Progress while its tasks work, so its follow-up never ran.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_main_ticket_in_progress_without_a_run_gets_its_follow_up_once() {
        let b = board();
        let main = due(&b, "Main", main_with(json!({})));
        let plain = due(&b, "Ordinary", json!({ "status": "in_progress" }));
        let slot = due(&b, "Waits for the folder", json!({ "main": true, "status": "in_progress", "slotWait": { "at": SET, "from": { "status": "review", "outcome": null } } }));
        let limit = due(&b, "At its limit", json!({ "main": true, "status": "in_progress", "outcome": "limit", "limit": { "auto": true } }));
        assert_eq!(b.runs.due_follow_ups("b"), [main.clone()], "not {plain}, {slot} or {limit}");
        b.runs.follow_up_tick();
        b.runs.follow_up_tick();
        assert_eq!(woke(&b, &main), 1);
        assert!(!b.runs.get("b", &main).unwrap().is("followUp"));
        assert_eq!(woke(&b, &plain), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_main_ticket_in_progress_is_told_when_its_time_passed_long_ago() {
        let b = board();
        let main = due(&b, "Main", main_with(json!({})));
        b.runs.patch("b", &main, obj(json!({ "followUp": { "dueAt": SET, "note": "check", "cancelOnReply": false, "setAt": SET } }))).unwrap();
        b.runs.follow_up_tick();
        let t = b.runs.get("b", &main).unwrap();
        assert!(js::truthy(t.get("followUp").and_then(|f| f.get("missedAt"))));
        assert_eq!(woke(&b, &main), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_main_ticket_its_plan_is_waking_or_that_is_about_to_start_isnt_woken_twice() {
        let b = board();
        let event = due(&b, "A task just ended", main_with(json!({ "inbox": ["finished: t_1"] })));
        let waking = due(&b, "Its plan wakes it now", main_with(json!({ "awaiting": "event" })));
        let mut ready = main_with(json!({}));
        ready["status"] = "ready".into();
        let ready = due(&b, "About to start", ready);
        assert!(b.runs.due_follow_ups("b").is_empty());
        // The plan's wake came between the list and the wake: decided again there.
        for id in [&event, &waking, &ready] {
            b.runs.wake_follow_up("b", id, false).unwrap();
            assert_eq!(woke(&b, id), 0);
            assert!(b.runs.get("b", id).unwrap().is("followUp"), "kept for after that run");
        }
        // The plan's wake is over: the follow-up still comes.
        b.runs.patch("b", &waking, obj(json!({ "status": "review", "plan": main_with(json!({}))["plan"] }))).unwrap();
        assert_eq!(b.runs.due_follow_ups("b"), [waking]);
        // Parked in Done or with a paused plan nothing else wakes it, so its follow-up does, as before.
        let mut parked = main_with(json!({ "inbox": ["finished: t_1"] }));
        parked["status"] = "done".into();
        let parked = due(&b, "Parked", parked);
        let paused = due(&b, "Paused", main_with(json!({ "state": "paused", "inbox": ["finished: t_1"] })));
        let now = b.runs.due_follow_ups("b");
        assert!(now.contains(&parked) && now.contains(&paused), "{now:?}");
    }

    // Bug t_20261228_3avn: after a check the question from before it was gone from Needs you.
    #[test]
    fn a_question_asked_before_a_check_is_kept_for_the_user() {
        let kept = |more: Value, said: &str| {
            let mut t = json!({ "id": "a", "status": "planning" });
            t.as_object_mut().unwrap().extend(obj(more));
            let s = json!({ "lastMessage": { "role": "assistant", "at": SET, "text": said } });
            question_kept(&Tk::from_json(obj(t), false), Some(&s))
        };
        let asks = "No answer yet.\n\n**Shall I write to the owner?**";
        assert_eq!(kept(json!({}), asks).as_deref(), Some(asks));
        assert_eq!(kept(json!({}), "No answer yet. I look again at noon."), None);
        // From before an earlier check, and this one's reply asked nothing; a newer question takes its place.
        assert_eq!(kept(json!({ "askedInWords": "Which size?" }), "Nothing new.").as_deref(), Some("Which size?"));
        assert_eq!(kept(json!({ "askedInWords": "Which size?" }), asks).as_deref(), Some(asks));
        // Put on Tracking only after the question: the user let it go. Before it: the question is newer.
        let tracking = |since: &str| json!({ "tracking": { "on": true, "since": since } });
        assert_eq!(kept(tracking("2026-12-01T10:30:00.000Z"), asks), None);
        assert_eq!(kept(tracking("2026-12-01T09:00:00.000Z"), asks).as_deref(), Some(asks));
        // A check that ended with status "questions", and an open form, which needs no keeping.
        assert_eq!(kept(json!({ "outcome": "needs_input" }), "I need your word on the size.").as_deref(), Some("I need your word on the size."));
        let open = json!({ "openQuestions": 1, "openFormId": "f1", "lastMessage": { "role": "assistant", "at": SET, "text": asks } });
        assert_eq!(question_kept(&Tk::from_json(obj(json!({ "id": "a", "status": "planning" })), false), Some(&open)), None);
        // Work in Review stands under Ready to check, as before.
        assert_eq!(kept(json!({ "status": "review" }), asks), None);
    }
}
