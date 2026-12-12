//! `ckanban-board-helper`: the helper (waits, messages, notifications, push) and Telegram with its front desk
//! (rust/board/README.md has the map).

pub mod helper; // P1a
pub mod telegram; // P1c

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_runloop::cat;
pub use ckanban_board_runloop::{activity, api, browsers, bus, chat, core, dryrun, events, extras, families, gate, git, huddles, index, lock, mode, prompts, provider, quickchat, runloop, runs, sessions, team, tickets};
pub use ckanban_board_schedules::schedules;
