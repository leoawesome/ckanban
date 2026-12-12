//! `ckanban-board-prompts`: the board's prompts and teammates (rust/board/README.md has the map).

pub mod prompts; // R4
pub mod team; // R11b

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_base::cat;
pub use ckanban_board_base::{activity, api, bus, chat, dryrun, events, gate, index, lock, mode, provider, runs, sessions};
