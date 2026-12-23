//! Proof that a request comes from a run or chat of this board that is working right now. The board makes one secret
//! per run (`LivePass::issue`), hands it to the run with its identity (`CKANBAN_TEAM_TOKEN`, sent back as
//! `x-ckanban-team-pass`) and forgets it when the run ends. A run's header alone is only the caller's word: with a pass
//! the daemon knows which run, chat or teammate is calling (`rust/src/board_mode.rs`, `identify`).

use std::collections::HashMap;
use std::sync::LazyLock;

use parking_lot::Mutex;

/// Who holds a pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Seat {
    /// The ticket's own run or chat reply.
    Run,
    /// A teammate the user asked into the ticket's chat (its handle).
    Visitor(String),
    /// A teammate in a huddle of the ticket: what it sends as `x-ckanban-huddle-agent` (`<huddle>/<handle>/<token>`).
    Huddle(String),
    /// A quick chat.
    Quick,
}

/// A caller proven to be alive: its board, its ticket (or quick chat), and its seat there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Live {
    pub board: String,
    pub id: String,
    pub seat: Seat,
    /// Only named, by a program outside the board (the user's own terminal), with no pass. It says who to credit and
    /// which run a start counts against; it gives nothing the same program lacks without the name (`proven`).
    pub named: bool,
}

impl Live {
    /// It showed the pass of a run or chat that works now.
    pub fn proven(&self) -> bool {
        !self.named
    }

    /// `<board>/<ticket or quick chat>`, as the identity headers write it.
    pub fn owner(&self) -> String {
        format!("{}/{}", self.board, self.id)
    }

    /// Its ticket; None for a quick chat.
    pub fn ticket(&self) -> Option<&str> {
        (self.seat != Seat::Quick).then_some(self.id.as_str())
    }

    /// A teammate beside the ticket's own run (visiting its chat, or in its huddle): it may do what the run may, and
    /// it is credited by its own name.
    pub fn beside(&self) -> bool {
        matches!(self.seat, Seat::Visitor(_) | Seat::Huddle(_))
    }

    /// Who did it, for a history line ("... by @maya, visiting t_1"). `Who::by` says more for a ticket's own run.
    pub fn by(&self) -> String {
        match &self.seat {
            Seat::Run => format!("by the run of {}", self.id),
            Seat::Visitor(h) => format!("by @{}, visiting {}", h.trim_start_matches('@'), self.id),
            Seat::Huddle(h) => format!("by @{} in a huddle of {}", h.split('/').nth(1).unwrap_or("a teammate").trim_start_matches('@'), self.id),
            Seat::Quick => format!("by the quick chat {}", self.id),
        }
    }
}

/// The passes of the runs alive now, by secret. One per working run, so it stays small.
static LIVE: LazyLock<Mutex<HashMap<String, Live>>> = LazyLock::new(Default::default);

/// One run's pass: valid until this is dropped, with the run.
pub struct LivePass(String);

impl LivePass {
    /// Makes a pass for the run `identity` describes and puts it there. `seat` None: the ticket's own run, or the quick
    /// chat. None when the identity names no ticket and no chat, or the system gives no random bytes.
    pub fn issue(identity: &mut crate::provider::Identity, seat: Option<Seat>) -> Option<Self> {
        let owner = identity.quick_chat.as_ref().or(identity.ticket.as_ref())?;
        let (board, id) = owner.split_once('/').filter(|(b, i)| !b.is_empty() && !i.is_empty())?;
        let seat = seat.unwrap_or(if identity.quick_chat.is_some() { Seat::Quick } else { Seat::Run });
        let live = Live { board: board.into(), id: id.into(), seat, named: false };
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).ok()?;
        let key: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        LIVE.lock().insert(key.clone(), live);
        identity.team_pass = Some(key.clone());
        Some(Self(key))
    }
}

impl Drop for LivePass {
    fn drop(&mut self) {
        LIVE.lock().remove(&self.0);
    }
}

/// Whose pass this is, while its run works.
pub fn find(key: &str) -> Option<Live> {
    LIVE.lock().get(key).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::Identity;

    #[test]
    fn a_pass_lives_as_long_as_its_run() {
        let mut run = Identity { ticket: Some("b/t_1".into()), ..Default::default() };
        let pass = LivePass::issue(&mut run, None).unwrap();
        let key = run.team_pass.clone().unwrap();
        assert_eq!(find(&key), Some(Live { board: "b".into(), id: "t_1".into(), seat: Seat::Run, named: false }));
        let mut guest = Identity { ticket: Some("b/t_1".into()), ..Default::default() };
        let _visitor = LivePass::issue(&mut guest, Some(Seat::Visitor("maya".into()))).unwrap();
        assert_ne!(guest.team_pass, run.team_pass);
        assert!(find(guest.team_pass.as_deref().unwrap()).unwrap().beside());
        drop(pass);
        assert_eq!(find(&key), None, "a finished run's pass is worth nothing");
        assert_eq!(find(""), None);
        let mut quick = Identity { quick_chat: Some("b/q_1".into()), ..Default::default() };
        let _q = LivePass::issue(&mut quick, None).unwrap();
        assert_eq!(find(quick.team_pass.as_deref().unwrap()).unwrap().ticket(), None);
        assert!(LivePass::issue(&mut Identity::default(), None).is_none());
    }
}
