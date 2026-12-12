//! `ckanban-board-schedules`: schedules and one-time jobs (rust/board/README.md has the map).

pub mod schedules; // R10

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_runloop::cat;
pub use ckanban_board_runloop::{activity, api, browsers, bus, chat, core, dryrun, events, extras, families, gate, git, huddles, index, lock, mode, prompts, provider, quickchat, runloop, runs, sessions, team, tickets};
