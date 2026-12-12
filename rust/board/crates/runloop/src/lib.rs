//! `ckanban-board-runloop`: the run loop, ticket chat and quick chats (rust/board/README.md has the map).

pub mod chat; // R7b
pub mod quickchat; // R8
pub mod runloop; // R7a

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_browsers::browsers;
pub use ckanban_board_sessions::cat;
pub use ckanban_board_sessions::{activity, api, bus, core, dryrun, events, extras, families, gate, git, huddles, index, lock, mode, prompts, provider, runs, sessions, team, tickets};
