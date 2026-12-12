//! `ckanban-board-huddles`: huddles (helpers, sessions, findings, copies); rust/board/README.md has the map.

pub mod huddles; // R11a

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_runloop::cat;
pub use ckanban_board_runloop::{activity, api, browsers, bus, chat, core, dryrun, events, extras, families, gate, git, index, lock, mode, prompts, provider, quickchat, runloop, runs, sessions, team, tickets};
