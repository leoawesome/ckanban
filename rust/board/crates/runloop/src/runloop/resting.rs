//! Messages for a resting teammate. While a ticket waits for a usage limit (or for its AI before the first run), a
//! message the user sends doesn't end the rest: it is kept in the ticket's queue with state "held" (`index::desk`),
//! survives a restart, and is read once when the teammate is back.
//!
//! - Held: only what the user sends (typed, a form's answer, an outside chat). Other tickets' messages, a planner's, a
//!   huddle's wake, a follow-up and an automation's item keep their own rules.
//! - The rest ends in one place, `go_on`: the reset, try now, or someone else who
//!   carries on. The first waiting message is then the run's prompt, with a hidden note to carry the cut-off work on
//!   too; the rest go to the same run. With none waiting it sends "continue", as before.
//! - Any other run that takes the ticket over (`begin`) takes the waiting messages along; a run cut off by the limit
//!   puts the ones it never read back to "held" (`limit_hit`), so none is stuck, lost or sent twice.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, msg_id, msg_state, obj, queued_of};
use super::limit::CONTINUE_TEXT;
use super::types::ChatOptions;
use crate::index::desk;
use crate::index::ticket::Tk;

/// On a ticket: its work run was held at a limit before it reached Claude, so the work starts whole, not with
/// "continue" or a message alone. Goes once a work run got through.
pub(super) const WHOLE: &str = "wholeStart";

/// The message that starts the run: `first`, else the user's oldest. None: nothing of the user's waits, so it starts
/// with "continue" and what others left follows.
fn pick<'a>(kept: &'a [Map<String, Value>], first: Option<&str>) -> Option<&'a Map<String, Value>> {
    let mut users = kept.iter().filter(|m| desk::of_user(m));
    first.and_then(|f| kept.iter().find(|m| msg_id(m) == f)).or_else(|| users.next())
}

/// The ticket's work never reached Claude (`WHOLE`) and is still wanted.
pub(super) fn starts_whole(t: &Tk) -> bool {
    t.is(WHOLE) && !matches!(t.status.as_str(), "planning" | "backlog" | "done")
}

impl RunLoop {
    /// The teammate rests now and can't take a message yet. After the reset (and the watcher's minute of slack) it can.
    pub(super) fn rests_now(&self, _slug: &str, t: &Tk) -> bool {
        if desk::waits_to_start(t) {
            return true;
        }
        if !desk::waits_for_limit(t) {
            return false;
        }
        desk::due_at(t).is_some_and(|d| self.now() < d)
    }

    /// Whether a message sent with `opts` waits for the teammate.
    pub(super) fn holds(&self, slug: &str, t: &Tk, opts: &ChatOptions) -> bool {
        opts.from_user() && !opts.wake && opts.slash.as_deref() != Some("local") && self.rests_now(slug, t)
    }

    /// Keeps a message for the resting teammate. Nothing starts and the rest stays as it is, except that it now ends
    /// by itself at the reset (the user asked for something).
    pub(super) fn hold(&self, slug: &str, id: &str, mut msg: Map<String, Value>) -> Result<Arc<Tk>, RunError> {
        msg.insert("state".into(), desk::HELD.into());
        Ok(self.tickets.update_with(slug, id, move |meta| {
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            q.push(Value::Object(msg));
            let mut p = obj(json!({ "queued": q }));
            if let Some(l) = meta.get("limit").and_then(Value::as_object).and_then(desk::hold_limit) {
                p.insert("limit".into(), l);
            }
            Ok(p)
        })?)
    }

    /// The messages that go along when the ticket carries on, in order.
    fn kept(&self, slug: &str, id: &str) -> Vec<Map<String, Value>> {
        self.get(slug, id).map(|t| queued_of(&t).into_iter().filter(|m| matches!(msg_state(m), "held" | "queued")).collect()).unwrap_or_default()
    }

    /// Rewind's copy of the folder for the message `go_on` is about to send. Runs git, so call it before the board's
    /// choice is taken.
    pub(super) fn snap_for_go_on(&self, slug: &str, id: &str, first: Option<&str>) {
        if self.run_of(slug, id).is_some() {
            return;
        }
        let kept = self.kept(slug, id);
        let text = pick(&kept, first).and_then(|m| m.get("text")).and_then(Value::as_str).unwrap_or(CONTINUE_TEXT).to_string();
        self.snapshot_before(slug, id, &text);
    }

    /// The rest is over: the ticket carries on with the messages that waited, or with "continue". `first`: the message
    /// that goes first (else the oldest).
    pub(super) fn go_on(&self, slug: &str, id: &str, first: Option<&str>) -> Result<Arc<Tk>, RunError> {
        self.go_on_with(slug, id, first, CONTINUE_TEXT)
    }

    /// `go_on`, sending `text` when no message waits (someone new starts with the words of its hand-off).
    pub(super) fn go_on_with(&self, slug: &str, id: &str, first: Option<&str>, text: &str) -> Result<Arc<Tk>, RunError> {
        self.continue_chat(slug, id, first, text, false)
    }

    pub(super) fn resume_ticket(&self, slug: &str, id: &str) -> Result<Arc<Tk>, RunError> {
        self.continue_chat(slug, id, None, CONTINUE_TEXT, true)
    }

    fn continue_chat(&self, slug: &str, id: &str, first: Option<&str>, text: &str, ticket_resume: bool) -> Result<Arc<Tk>, RunError> {
        let _g = self.decide.lock();
        let t = self.get(slug, id).filter(|_| self.run_of(slug, id).is_none());
        if let Some(t) = t.as_ref().filter(|t| starts_whole(t)) {
            return self.start_whole(slug, id, t);
        }
        let kept = self.kept(slug, id);
        // An interview held before its first question asks it now.
        if kept.is_empty() && text == CONTINUE_TEXT && t.is_some_and(|t| t.status == "planning" && !t.is("sessionStarted")) {
            self.patch(slug, id, obj(json!({ "limit": null, "outcome": null, "error": null })))?;
            let chat = super::types::Chat { mode: "refine".into(), writer: super::writer::By::Board.into(), ..Default::default() };
            if let Some(why) = self.start(slug, id, Some(chat), None) {
                return Err(RunError::conflict(why));
            }
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        let Some(m) = pick(&kept, first).cloned() else {
            return self.chat_now(slug, id, text, ChatOptions { wake: true, ticket_resume, carries_on: true, ..Default::default() });
        };
        self.requeue_held(slug, id, desk::HELD, "queued");
        if let Some(run) = self.run_of(slug, id) {
            for m in &kept {
                self.steer(&run, m);
            }
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        let mut opts = ChatOptions::of_message(&m);
        opts.wake = true;
        opts.ticket_resume = ticket_resume;
        opts.after_limit |= !ticket_resume;
        opts.msg_id = Some(msg_id(&m).to_string());
        let text = m.get("text").and_then(Value::as_str).unwrap_or("").to_string();
        let out = self.chat_now(slug, id, &text, opts);
        if out.is_err() {
            // It couldn't start: the user sends them again, or takes them back.
            self.requeue_held(slug, id, "queued", "unsent");
        }
        out
    }

    /// The work as Ready starts it; the messages that waited go along (`begin`). While it can't start this second, it
    /// waits its turn in Ready.
    pub(super) fn start_whole(&self, slug: &str, id: &str, t: &Tk) -> Result<Arc<Tk>, RunError> {
        self.patch(slug, id, obj(json!({ "limit": null, "outcome": null, "error": null, "status": "ready", "lastActivity": null })))?;
        if self.folder_busy(slug, t) || self.restart_pending() {
            self.dispatch(slug);
        } else if let Some(why) = self.start(slug, id, None, None) {
            return Err(RunError::conflict(why));
        }
        self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))
    }

    /// A reply that never reached Claude: a message that isn't in the queue (another ticket's, a wake, a follow-up)
    /// goes there, so it is read once Claude can work. The user's own are in it until they are read.
    pub(super) fn keep_unread(&self, run: &super::board::ActiveRun, c: &super::types::Chat) {
        if run.st.lock().prompt_msg_id.is_some() || c.nudge || c.carries_on || c.slash.is_some() || crate::runs::js::trim(&c.text).is_empty() {
            return;
        }
        let opts = ChatOptions { peer: c.quiet, host_wake: c.host_wake, follow_up: c.follow_up, from_planner: !c.user, writer: c.writer.clone(), ..Default::default() };
        self.queue_unread(&run.slug, &run.id, &c.text, &opts);
    }

    pub(super) fn queue_unread(&self, slug: &str, id: &str, text: &str, opts: &ChatOptions) {
        let mut msg = obj(json!({ "id": super::board::uuid(), "text": text, "at": ckanban_core::time::iso(self.now()), "state": "queued" }));
        msg.extend(opts.flags());
        let _ = self.tickets.update_with(slug, id, move |meta| {
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            q.push(Value::Object(msg));
            Ok(obj(json!({ "queued": q })))
        });
    }

    /// Send now on a message that waits: like try now, with this one first. Nobody has to rest for it: after a hand-over
    /// whose work hasn't gone on yet, it starts the one who sits there now.
    pub(super) fn send_held(&self, slug: &str, id: &str, msg: &str) -> Result<Arc<Tk>, RunError> {
        if self.get(slug, id).is_some_and(|t| desk::rest(&t).is_some()) {
            return self.try_now(slug, id, Some(msg));
        }
        self.snap_for_go_on(slug, id, Some(msg));
        let _g = self.decide.lock();
        // The work went on, or the message was taken back, meanwhile.
        if !self.get(slug, id).is_some_and(|t| queued_of(&t).iter().any(|m| msg_id(m) == msg && msg_state(m) == desk::HELD)) {
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        self.go_on(slug, id, Some(msg))
    }

    /// At start, once unfinished deletions are settled: a desk with waiting messages where nobody rests (the board stopped
    /// between a hand-over and the new one's start) goes on. Looks at the board's lists in memory.
    pub fn start_held(&self) {
        for slug in self.boards() {
            let list = self.tickets.list(&slug);
            for t in list.tickets.iter().filter(|t| t.s("outcome") != Some("stopped") && desk::held(&t.json) > 0 && desk::rest(t).is_none() && matches!(t.status.as_str(), "planning" | "in_progress" | "review")) {
                if self.is_running(&slug, &t.id) || self.restart_pending() || self.shutting_down() {
                    continue;
                }
                self.snap_for_go_on(&slug, &t.id, None);
                let _g = self.decide.lock();
                if self.is_running(&slug, &t.id) || !self.get(&slug, &t.id).is_some_and(|t| t.s("outcome") != Some("stopped") && desk::held(&t.json) > 0 && desk::rest(&t).is_none()) {
                    continue;
                }
                if let Err(e) = self.go_on(&slug, &t.id, None) {
                    eprintln!("ticket {slug}/{}: its waiting message couldn't start the work: {}", t.id, e.message);
                }
            }
        }
    }

    /// The board starts: the user's messages at a resting desk wait for the teammate, also those a board from before this
    /// rule left as "queued".
    pub(super) fn keep_held(&self, slug: &str, id: &str) {
        if self.get(slug, id).is_some_and(|t| desk::set_state_of(&t.json, "queued", desk::HELD, desk::of_user).is_some()) {
            let _ = self.tickets.update_with(slug, id, |meta| Ok(desk::set_state_of(meta, "queued", desk::HELD, desk::of_user).map(|q| obj(json!({ "queued": q }))).unwrap_or_default()));
        }
    }

    /// Every message in state `from` becomes `to`.
    pub(super) fn requeue_held(&self, slug: &str, id: &str, from: &str, to: &str) {
        if !self.get(slug, id).is_some_and(|t| desk::set_state(&t.json, from, to).is_some()) {
            return;
        }
        let (from, to) = (from.to_string(), to.to_string());
        let _ = self.tickets.update_with(slug, id, move |meta| Ok(desk::set_state(meta, &from, &to).map(|q| obj(json!({ "queued": q }))).unwrap_or_default()));
    }

    /// `POST desk/try-now`: don't wait for the reset. The same as Continue now on the limit banner; a ticket that waits
    /// for its AI before its first run starts. `first`: the waiting message that goes first.
    pub fn try_now(&self, slug: &str, id: &str, first: Option<&str>) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        if desk::waits_to_start(&t) {
            let _g = self.decide.lock();
            let Some(w) = self.get(slug, id).filter(|t| desk::waits_to_start(t) && !self.is_running(slug, id)).and_then(|t| t.get("waitsForAi").cloned()) else {
                return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
            };
            if self.folder_busy(slug, &t) || self.restart_pending() || self.shutting_down() {
                // Not this second, whoever works: due now, so the watcher starts it once it can (`ai_waits_tick`).
                let mut w = w.as_object().cloned().unwrap_or_default();
                w.extend(obj(json!({ "resetAt": ckanban_core::time::iso(self.now()), "userSet": true })));
                return self.patch(slug, id, obj(json!({ "waitsForAi": w })));
            }
            self.patch(slug, id, obj(json!({ "waitsForAi": null, "lastActivity": null })))?;
            // Straight to the run: `dispatch` would find its AI still at its limit and wait again.
            if let Some(why) = self.start(slug, id, None, None) {
                return Err(RunError::conflict(why));
            }
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        if !desk::waits_for_limit(&t) {
            return Err(RunError::conflict("nobody rests at this desk"));
        }
        self.snap_for_go_on(slug, id, first);
        let _g = self.decide.lock();
        // Two requests at once, or the reset came in between: the run that started took everything along.
        if !self.get(slug, id).is_some_and(|t| desk::waits_for_limit(&t)) {
            return self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")));
        }
        self.go_on(slug, id, first)
    }

    /// A resting teammate the user gave another AI since: each desk where it rests (at its limit, or waiting to
    /// start) carries on with it now, through the one hand-off path. Only an AI change counts. Reads the teammate files once per pass, and only while such a desk rests.
    pub(super) fn moved_teammates_tick(&self) {
        for slug in self.boards() {
            let resting: Vec<Arc<Tk>> = self
                .tickets
                .list(&slug)
                .tickets
                .iter()
                .filter(|t| t.s("teammate").is_some_and(|s| !s.is_empty()) && (desk::waits_for_limit(t) || desk::waits_to_start(t)))
                .cloned()
                .collect();
            if resting.is_empty() {
                continue;
            }
            let team = self.who(&slug);
            let mut look = None;
            for t in resting {
                if self.is_running(&slug, &t.id) {
                    continue;
                }
                let row = team.as_ref().and_then(|w| self.tickets.at_desk(&slug, &t, None, w)).and_then(|s| s.row);
                let Some(seat) = row.and_then(|r| super::seat::Seat::of_row(&self.settled(r))) else { continue };
                if seat.ai == self.seat_of(&slug, &t).ai {
                    continue;
                }
                let look = look.get_or_insert_with(|| self.look());
                if self.seat_blocked(&slug, &seat, look, Some(&t)).is_some() {
                    continue;
                }
                match self.reseat(&slug, &t, &seat, true) {
                    Ok(_) => self.note(&slug, &t.id, &format!("{} works on {} now: it carries on here.", self.mention(&slug, &seat.who), crate::provider::provider_name(seat.ai))),
                    Err(e) => eprintln!("ticket {slug}/{}: @{} couldn't carry on on its new AI: {}", t.id, seat.who, e.message),
                }
            }
        }
    }
}
