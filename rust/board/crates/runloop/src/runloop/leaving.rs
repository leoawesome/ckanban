//! The desks of a teammate that is being deleted (`rust/board/src/teammates/delete.rs`): each goes to somebody else
//! through the desk's own hand-over (`handoff.rs` `reseat`), and comes back with Undo while nobody worked there since.
//!
//! The hand-over itself starts nobody: the work goes on a little later (`start_given`), once the whole deletion is done
//! and its Undo is gone, so an Undo finds the desks as they were left.

use std::time::Duration;

use serde_json::Value;

use super::board::{RunError, RunLoop, msg_id, msg_state, queued_of};
use super::handoff::handoff_text;
use crate::index::desk::{self, UNDO};
use crate::index::ticket::Tk;
use crate::provider::conversation_provider;
use crate::tickets::writer::block;

/// How long a stopped run gets to end.
const STOP_FOR: Duration = Duration::from_secs(60);

/// What became of a desk an Undo asked back (`take_back_desk`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TakenBack {
    Back,
    /// Somebody worked there since, the user wrote, or it was handed on: it stays as it is.
    Worked,
    /// It never left, or the ticket is gone.
    Nothing,
}

/// The hand-over of `t`'s desk from `from` to `who` at `since` (an ISO time) or later, while Undo can still find it.
fn handed(t: &Tk, from: &str, who: &str, since: &str) -> bool {
    let u = t.get(UNDO);
    let s = |k: &str| u.and_then(|u| u.get(k)).and_then(Value::as_str).unwrap_or("");
    s("who") == from && s("next") == who && s("at") >= since
}

impl RunLoop {
    /// Asks the runs at these desks to stop, all at once; `give_desk` waits for each.
    pub fn stop_desks(&self, desks: &[(String, String)]) {
        for (slug, id) in desks {
            if let Some(r) = self.run_of(slug, id) {
                self.stop_run(&r);
            }
        }
    }

    /// `from`'s desk goes to `who`, without starting them. True: it was handed over now; false: `from` doesn't sit there
    /// (any more). Somebody who rests may take it, the work then waits for them. Blocking (a running one is stopped
    /// first, git is asked for the changed files).
    pub fn give_desk(&self, slug: &str, id: &str, from: &str, who: &str) -> Result<bool, RunError> {
        let sits = |t: &Tk| self.seat_of(slug, t).who == from;
        let Some(t) = self.get(slug, id).filter(|t| sits(t)) else { return Ok(false) };
        if let Some(r) = self.run_of(slug, id) {
            // What it hasn't read yet waits for the next one: the stop leaves it to the user ("unsent").
            let unread: Vec<String> = queued_of(&self.get(slug, id).unwrap_or(t.clone())).iter().filter(|m| msg_state(m) == "queued").map(|m| msg_id(m).to_string()).collect();
            self.stop_run(&r);
            if block(async { tokio::time::timeout(STOP_FOR, r.finished()).await }).is_err() {
                return Err(RunError::conflict(format!("@{from} is still stopping at \"{}\": try again in a moment.", t.title)));
            }
            self.wait_again(slug, id, &unread);
        }
        let seat = self.seat(slug, who)?;
        // As the run left it.
        let Some(t) = self.get(slug, id).filter(|t| sits(t)) else { return Ok(false) };
        self.reseat(slug, &t, &seat, false)?;
        Ok(true)
    }

    /// The work at a desk `give_desk` handed to `who` goes on, unless it already does or somebody else sits there.
    pub fn start_given(&self, slug: &str, id: &str, from: &str, who: &str, since: &str) -> Result<(), RunError> {
        let Some(t) = self.get(slug, id).filter(|t| t.status != "done" && handed(t, from, who, since)) else { return Ok(()) };
        if self.is_running(slug, id) || t.is("sessionStarted") {
            return Ok(());
        }
        if conversation_provider(&t.json).is_none() {
            // Stopped before its first word, or it waited for its AI: back in the line.
            if t.status == "review" && t.s("outcome") == Some("stopped") {
                self.patch(slug, id, super::board::obj(serde_json::json!({ "status": "ready", "outcome": null })))?;
            }
            self.dispatch(slug);
            return Ok(());
        }
        self.snap_for_go_on(slug, id, None);
        let _g = self.decide.lock();
        // An Undo or the user's own message may have come meanwhile.
        if self.is_running(slug, id) || !self.get(slug, id).is_some_and(|t| handed(&t, from, who, since)) {
            return Ok(());
        }
        self.go_on_with(slug, id, None, &handoff_text(&self.mention(slug, from))).map(|_| ())
    }

    /// Undo of `give_desk`: `from` sits there again with its own chat and wait, if nobody worked there since. `resume`:
    /// it was at work when it was stopped, so it goes on.
    pub fn take_back_desk(&self, slug: &str, id: &str, from: &str, who: &str, since: &str, resume: bool) -> Result<TakenBack, RunError> {
        let Some(t) = self.get(slug, id) else { return Ok(TakenBack::Nothing) };
        if !handed(&t, from, who, since) {
            return Ok(if self.seat_of(slug, &t).who == from { TakenBack::Nothing } else { TakenBack::Worked });
        }
        if self.is_running(slug, id) || t.is("sessionStarted") {
            return Ok(TakenBack::Worked);
        }
        let waiting: Vec<String> = queued_of(&t).iter().filter(|m| matches!(msg_state(m), "held" | "queued")).map(|m| msg_id(m).to_string()).collect();
        self.desk_undo(slug, id)?;
        if resume {
            self.wait_again(slug, id, &waiting);
            self.resume_desk(slug, id)?;
        }
        Ok(TakenBack::Back)
    }

    /// The messages `ids` that a stop or an Undo left unsent go out with the work that goes on here.
    fn wait_again(&self, slug: &str, id: &str, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let ids = ids.to_vec();
        let _ = self.tickets.update_with(slug, id, move |meta| {
            let mut q = meta.get("queued").and_then(Value::as_array).cloned().unwrap_or_default();
            for m in q.iter_mut() {
                let its = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("");
                if its("state") == "unsent" && ids.iter().any(|i| i == its("id")) {
                    m["state"] = desk::HELD.into();
                }
            }
            Ok(super::board::obj(serde_json::json!({ "queued": q })))
        });
    }

    /// A run that was stopped only for a hand-over that didn't happen goes on.
    pub fn resume_desk(&self, slug: &str, id: &str) -> Result<(), RunError> {
        let Some(t) = self.get(slug, id).filter(|t| t.status != "done" && !self.is_running(slug, &t.id)) else { return Ok(()) };
        if desk::rest(&t).is_some() {
            return Ok(());
        }
        if conversation_provider(&t.json).is_none() {
            // Stopped before its first word: back in the line.
            self.patch(slug, id, super::board::obj(serde_json::json!({ "status": "ready", "outcome": null })))?;
            self.dispatch(slug);
            return Ok(());
        }
        let _g = self.decide.lock();
        self.go_on(slug, id, None).map(|_| ())
    }

    /// Nobody has worked here since the last hand-over.
    pub fn not_begun(&self, slug: &str, id: &str) -> bool {
        !self.is_running(slug, id) && self.get(slug, id).is_some_and(|t| t.status != "done" && !t.is("sessionStarted"))
    }

    /// Whether somebody's work at this desk goes on by itself once it is handed over: it is at work, or it waits for its
    /// own credit.
    pub fn works_on(&self, slug: &str, t: &Tk) -> bool {
        self.is_running(slug, &t.id) || desk::rest(t).is_some()
    }
}
