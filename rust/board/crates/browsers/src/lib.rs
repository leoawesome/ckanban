//! `ckanban-board-browsers`: board browsers, terminals and shared devices (rust/board/README.md has the map).

pub mod browsers; // R9

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_data::cat;
pub use ckanban_board_data::{activity, api, bus, chat, core, dryrun, events, families, gate, git, huddles, index, lock, mode, prompts, provider, runloop, runs, sessions, team, tickets};
