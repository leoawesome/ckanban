//! `ckanban-board-sessions`: sessions and transcripts (the service, routes, search, watcher) and the extras (plan
//! meter, lessons, mockups, usage); rust/board/README.md has the map.

pub mod extras; // R12
pub mod sessions; // R5

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_data::cat;
pub use ckanban_board_data::{activity, api, bus, chat, core, dryrun, events, families, gate, git, huddles, index, lock, mode, prompts, provider, runloop, runs, team, tickets};
