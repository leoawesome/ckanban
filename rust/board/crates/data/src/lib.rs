//! `ckanban-board-data`: the board's data (rust/board/README.md has the map): the core, the board index, tickets and
//! their routes, families, and the parts of `git`, `chat` and `runloop` that these need.

pub mod core;
pub mod families; // R2b
pub mod index; // R1
pub mod tickets; // R2a

// Parts of modules whose rest is in a crate above or below (same paths there).
pub mod chat;
pub mod git;
pub mod runloop;

// Lower crates' modules at their usual paths, so `crate::provider::...` works here as everywhere.
pub use ckanban_board_base::cat;
pub use ckanban_board_base::{activity, api, bus, dryrun, events, gate, lock, mode, provider, runs, sessions};
pub use ckanban_board_git::huddles;
pub use ckanban_board_prompts::{prompts, team};
