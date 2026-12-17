//! Starting work on a ticket that hosts a live huddle (every start: the UI's moves and starts, another program's move,
//! a run's `move_ticket`, a run's own move to Ready once its reply ends).
//!
//! - Every live huddle asked to close and no hand-in waits: the board closes them (the normal close, the summary
//!   kept) and the work starts.
//! - Otherwise the user's browser gets a 409 with `confirm: "huddle-open"` and the huddle's id and state, and may resend
//!   with `confirmParallel: true` (start anyway, the huddle stays) or `closeHuddle: true` (close it, then start).
//! - A run (or a huddle helper) is refused with a message saying which huddle is open and what to do.
//! - Other programs (the CLI, the helper) start as before.

use serde_json::{Value, json};

use super::hooks::BoardHooks;

/// Participants are still active (a helper mid-turn, a ticket run, an unanswered tag, an open finding; `LiveHuddle::why`).
pub const WORKING: &str = "working";
/// Nobody is active and nobody asked to close: the huddle looks finished but nobody said so.
pub const QUIET: &str = "quiet";
/// @main or a lead asked to close it (`request_close`, summary written), the user didn't keep it open, and nothing
/// but a hand-in waits for the user.
pub const CLOSE_REQUESTED: &str = "closeRequested";

/// A live huddle the user started on the ticket, and how far it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveHuddle {
    pub id: String,
    /// `WORKING`, `QUIET` or `CLOSE_REQUESTED`.
    pub state: &'static str,
    /// A helper's hand-in waits for accept or reject (it can't be accepted once the huddle is closed).
    pub hand_in_waiting: bool,
    /// Why a `WORKING` huddle holds the start, for the box's words: `WHY_ACTIVE`, `WHY_FINDING` or `WHY_TAG`; "" otherwise.
    pub why: &'static str,
}

/// A helper is mid-turn (or a ticket run in it works).
pub const WHY_ACTIVE: &str = "active";
/// Nobody works, but a finding is still open.
pub const WHY_FINDING: &str = "finding";
/// Nobody works and no finding is open, but a helper was tagged and hasn't answered yet.
pub const WHY_TAG: &str = "tag";

impl LiveHuddle {
    /// Finished: it asked to close and nothing waits, so the board may close it when the work starts.
    pub fn finished(&self) -> bool {
        self.state == CLOSE_REQUESTED && !self.hand_in_waiting
    }
}

/// The note in a huddle closed because its work was finished when the ticket's work started.
pub const FINISHED_WHY: &str = "it had asked to close and the ticket's work started";

/// The live huddle that holds the start, if any. With `close`, finished huddles are closed when that clears the way
/// (all of them finished); nothing is closed when one still holds the start. A close that fails holds the start.
pub fn start_gate(hooks: &dyn BoardHooks, slug: &str, id: &str, close: bool) -> Option<LiveHuddle> {
    let ids = match finished_ids(hooks, slug, id) {
        Ok(ids) => ids,
        Err(h) => return Some(h),
    };
    if close && let Err((hid, e)) = close_each(hooks, slug, &ids, Some(FINISHED_WHY)) {
        eprintln!("[board] couldn't close finished huddle {hid} of {slug}/{id}: {e}");
        return hooks.live_huddles(slug, id).into_iter().find(|h| h.id == hid);
    }
    None
}

/// The live huddles to close for the start (all of them finished), or the one that still holds it. Closes nothing,
/// so a move can check first and close only once its other checks pass (`close_each`).
pub fn finished_ids(hooks: &dyn BoardHooks, slug: &str, id: &str) -> Result<Vec<String>, LiveHuddle> {
    let live = hooks.live_huddles(slug, id);
    if let Some(h) = holding(&live) {
        return Err(h.clone());
    }
    Ok(live.into_iter().map(|h| h.id).collect())
}

/// Closes each huddle with `why`; the first that fails stops it: (its id, the error).
pub fn close_each(hooks: &dyn BoardHooks, slug: &str, ids: &[String], why: Option<&str>) -> Result<(), (String, String)> {
    for hid in ids {
        hooks.close_huddle(slug, hid, why).map_err(|e| (hid.clone(), e))?;
    }
    Ok(())
}

/// The user's Close huddle & start when a hand-in still waits (it can't be accepted once the huddle is closed).
pub fn hand_in_message(h: &LiveHuddle) -> String {
    format!("Not closed: a hand-in in huddle {} is waiting for your decision. Accept or reject it first, then start the work.", h.id)
}

/// The huddle that most holds a start: a working one, then a quiet one, then one with a hand-in waiting.
fn holding(live: &[LiveHuddle]) -> Option<&LiveHuddle> {
    let rank = |h: &LiveHuddle| match h.state {
        CLOSE_REQUESTED => 2,
        QUIET => 1,
        _ => 0,
    };
    live.iter().filter(|h| !h.finished()).min_by_key(|h| rank(h))
}

/// The 409 body: `{error, confirm: "huddle-open", huddleId, huddleState, handInWaiting}`, plus `huddleWhy` (active,
/// finding or tag) when the huddle is working.
pub fn body(h: &LiveHuddle, error: &str) -> Value {
    let mut b = json!({ "error": error, "confirm": "huddle-open", "huddleId": h.id, "huddleState": h.state, "handInWaiting": h.hand_in_waiting });
    if !h.why.is_empty() {
        b["huddleWhy"] = json!(h.why);
    }
    b
}

/// What the user's browser shows when nothing else is sent.
pub fn user_message(h: &LiveHuddle) -> String {
    match h.state {
        CLOSE_REQUESTED => "This ticket's huddle asked to close, but a hand-in is still waiting for a decision.".into(),
        QUIET => "This ticket's huddle has gone quiet but is still open.".into(),
        _ => match h.why {
            WHY_FINDING => "This ticket's huddle has an open finding.".into(),
            WHY_TAG => "This ticket's huddle is waiting for a teammate's answer.".into(),
            _ => "A huddle is already working on this ticket.".into(),
        },
    }
}

/// What a run is told when its move is refused.
pub fn run_message(h: &LiveHuddle) -> String {
    let what = match h.state {
        CLOSE_REQUESTED => "it asked to close",
        QUIET => "nobody in it is active, but nobody asked to close it",
        _ => "its participants are still working",
    };
    let next = if h.hand_in_waiting {
        "A hand-in is waiting: accept or reject it with huddle_review_changes first (it can't be accepted after the close), then close the huddle with huddle_close"
    } else {
        "Wait for it to finish, or close it with huddle_close once its summary is written (the board then closes it when the work starts)"
    };
    format!("Not moved: huddle {} on this ticket is still open ({what}), and the work can't start while it is. {next}, then move the ticket again.", h.id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    struct Fake {
        live: Vec<LiveHuddle>,
        closed: Mutex<Vec<(String, Option<String>)>>,
    }
    impl BoardHooks for Fake {
        fn live_huddles(&self, _slug: &str, _id: &str) -> Vec<LiveHuddle> {
            self.live.clone()
        }
        fn close_huddle(&self, _slug: &str, hid: &str, why: Option<&str>) -> Result<(), String> {
            self.closed.lock().push((hid.into(), why.map(str::to_string)));
            Ok(())
        }
    }
    fn h(id: &str, state: &'static str, wait: bool) -> LiveHuddle {
        LiveHuddle { id: id.into(), state, hand_in_waiting: wait, why: if state == WORKING { "active" } else { "" } }
    }
    fn fake(live: Vec<LiveHuddle>) -> Fake {
        Fake { live, closed: Mutex::new(vec![]) }
    }

    #[test]
    fn a_finished_huddle_is_closed_and_the_start_goes_through() {
        let f = fake(vec![h("h1", CLOSE_REQUESTED, false), h("h2", CLOSE_REQUESTED, false)]);
        assert_eq!(start_gate(&f, "b", "t", false), None);
        assert!(f.closed.lock().is_empty(), "a check alone closes nothing");
        assert_eq!(start_gate(&f, "b", "t", true), None);
        assert_eq!(*f.closed.lock(), vec![("h1".into(), Some(FINISHED_WHY.into())), ("h2".into(), Some(FINISHED_WHY.into()))]);
    }

    #[test]
    fn each_unfinished_state_holds_the_start_and_closes_nothing() {
        for (live, want) in [
            (vec![h("h1", CLOSE_REQUESTED, false), h("h2", WORKING, false)], "h2"),
            (vec![h("h1", QUIET, false), h("h2", WORKING, false)], "h2"),
            (vec![h("h1", CLOSE_REQUESTED, true), h("h2", QUIET, false)], "h2"),
            (vec![h("h1", CLOSE_REQUESTED, true)], "h1"),
        ] {
            let f = fake(live);
            assert_eq!(start_gate(&f, "b", "t", true).map(|x| x.id), Some(want.to_string()));
            assert!(f.closed.lock().is_empty());
        }
        assert_eq!(start_gate(&fake(vec![]), "b", "t", true), None);
    }

    #[test]
    fn the_409_body_and_the_runs_message_name_the_huddle() {
        let x = h("h3", QUIET, true);
        assert_eq!(
            body(&x, "e"),
            json!({ "error": "e", "confirm": "huddle-open", "huddleId": "h3", "huddleState": "quiet", "handInWaiting": true })
        );
        assert!(run_message(&x).contains("huddle h3") && run_message(&x).contains("huddle_review_changes"));
        assert!(run_message(&h("h4", WORKING, false)).contains("huddle_close"));
    }

    #[test]
    fn a_working_huddles_409_says_why() {
        assert_eq!(body(&h("h5", WORKING, false), "e")["huddleWhy"], "active");
        let finding = LiveHuddle { why: WHY_FINDING, ..h("h6", WORKING, false) };
        assert_eq!(body(&finding, "e")["huddleWhy"], "finding");
        assert_eq!(user_message(&finding), "This ticket's huddle has an open finding.");
        assert_eq!(user_message(&LiveHuddle { why: WHY_TAG, ..h("h7", WORKING, false) }), "This ticket's huddle is waiting for a teammate's answer.");
    }
}
