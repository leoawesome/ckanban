//! The parts of the run loop that code below it uses (`ckanban-board-runloop` re-exports them at the same paths):
//! ideas from run results, the offer to save steps as a snippet, the Ask passes, and the hand-off view.

pub mod ask_pass;
pub mod handoff_summary;
pub mod ideas;
pub mod snippet_offer;
