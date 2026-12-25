//! What Dreaming changes by itself and what it only offers: one row for each kind. The user starts with tickets and lets it
//! do more once it has proven good; to switch a kind over, change its row here and nothing else. A change by itself always
//! has Undo. Whatever the row says, words of the user's own and what `guard` stops become a ticket.

use super::change::Proposal;

#[derive(Clone, Copy, PartialEq)]
enum Way {
    Itself,
    Ticket,
}
use Way::{Itself, Ticket};

const KINDS: [(&str, Way); 11] = [
    ("rule", Itself),
    ("fact", Itself),
    ("memory for all boards", Ticket),
    ("file", Ticket),
    ("teammate", Ticket),
    ("snippet", Ticket),
    ("squad", Ticket),
    ("skill", Ticket),
    ("schedule", Ticket),
    ("automation", Ticket),
    ("alert", Ticket),
];

/// The reason of a ticket that is one only because of the table.
pub const FOR_NOW: &str = "For now only a board's own memory is changed without you.";

/// Tests only: `CKANBAN_TEST_DREAM_ITSELF` names more kinds, so the code that changes and undoes them stays tested.
fn itself(row: &str) -> bool {
    KINDS.iter().any(|(k, w)| *k == row && *w == Itself) || std::env::var("CKANBAN_TEST_DREAM_ITSELF").is_ok_and(|l| l.split(',').any(|k| k == row))
}

/// Why `x` becomes a ticket, None when its kind is changed by Dreaming itself.
pub fn asks(x: &Proposal) -> Option<&'static str> {
    let row = if x.all && matches!(x.kind.as_str(), "rule" | "fact") { "memory for all boards" } else { x.kind.as_str() };
    (!itself(row)).then_some(FOR_NOW)
}

/// The kinds that become a ticket, for the finder.
pub fn tickets() -> String {
    KINDS.iter().map(|k| k.0).filter(|k| !itself(k)).collect::<Vec<_>>().join(", ")
}
