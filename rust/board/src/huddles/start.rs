//! Starting work on a ticket that hosts a live huddle: each live huddle the user started, as the start check sees it
//! (the ticket routes' `huddle_gate` and a run's own move to Ready use it through the board hooks).

use super::model::{Obj, is_auto, list, participants, s};
use super::service::Huddles;
use serde_json::Value;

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

impl Huddles {
    /// The live huddles the user started on `ticket` (auto huddles run after the work and never hold a start).
    /// Only this ticket's open huddles are looked at, so it stays small on a big board.
    pub fn live_for_start(&self, slug: &str, ticket: &str) -> Vec<LiveHuddle> {
        self.files
            .open(slug)
            .iter()
            .filter(|h| s(h, "hostTicket") == ticket && s(h, "status") == "live" && !is_auto(h))
            .map(|h| {
                let (state, why) = self.start_state(slug, h);
                LiveHuddle { id: s(h, "id").to_string(), state, hand_in_waiting: hand_in_waiting(h), why }
            })
            .collect()
    }

    /// Someone working wins over a close request (it isn't finished yet). A close request counts only while nothing
    /// but a hand-in keeps the close from happening (`close_guard`) and the user didn't press Keep open; a waiting
    /// hand-in holds the start itself (`LiveHuddle::finished`). Otherwise `quiet`'s own rule, so the box asks.
    /// The second value: why a working huddle holds it (`WHY_*`), "" for the other states.
    fn start_state(&self, slug: &str, h: &Obj) -> (&'static str, &'static str) {
        if participants(h).into_iter().filter(|p| s(p, "kind") != "human").any(|p| self.working(slug, h, p)) {
            return (WORKING, WHY_ACTIVE);
        }
        let msgs = self.files.messages(slug, s(h, "id"));
        let asked = h.get("closeRequest").and_then(Value::as_object).is_some_and(|c| c.get("keptOpenAt").is_none_or(Value::is_null));
        if asked && self.close_guard(slug, h, &msgs, false).is_none() {
            return (CLOSE_REQUESTED, "");
        }
        if self.quiet(slug, h, &msgs).0 {
            return (QUIET, "");
        }
        // Nobody works (checked above), so `quiet` said no for an open finding or an unanswered tag.
        let finding = list(h, "findings").iter().any(|x| s(x, "status") == "open");
        (WORKING, if finding { WHY_FINDING } else { WHY_TAG })
    }
}

fn hand_in_waiting(h: &Obj) -> bool {
    list(h, "handIns").iter().any(|x| s(x, "status") == "waiting")
}
