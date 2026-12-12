//! `ckanban-board-git`: version history (copies of the folder, landing, pull requests, sweeps); rust/board/README.md
//! has the map. The git routes, the publisher, the same-files pass and the start jobs need the tickets, so they are in
//! `ckanban-board-data` under `git::` too.

pub mod git; // R6
pub mod huddles;

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_base::cat;
pub use ckanban_board_base::{activity, api, bus, chat, dryrun, events, gate, index, lock, mode, prompts, provider, runs, sessions, team};
