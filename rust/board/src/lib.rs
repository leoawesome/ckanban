//! `ckanban-board`: the board, runs and chat of ckanban in Rust, behind board mode (`docs/rust-port-board-plan.md`).
//! Nothing here runs unless board mode is on (`mode.rs`); the server (`rust/src/board_mode.rs`) calls into it.
//!
//! The code is split into crates by folder (`crates/`, map in README.md), so a change rebuilds only its own crate and
//! the ones above it. This top crate re-exports every module at its old path (`ckanban_board::runloop`, ...) for the
//! server and the tests, and holds the wiring that needs all of them (`tickets/wiring.rs`).

pub use ckanban_board_base::{activity, api, bus, dryrun, events, gate, lock, mode, runs};
pub use ckanban_board_browsers::browsers;
pub use ckanban_board_data::{core, families, git, index};
pub use ckanban_board_helper::helper;
pub use ckanban_board_huddles::huddles;
pub use ckanban_board_prompts::{prompts, team};
pub use ckanban_board_runloop::{chat, quickchat, runloop};
pub use ckanban_board_schedules::schedules;
pub use ckanban_board_sessions::{extras, sessions};

pub use ckanban_board_base::cat;

/// The AI providers: Claude and the provider layer (`ckanban-board-base`) with Codex, Gemini and Grok
/// (`ckanban-board-ais`), plus the test that runs every AI's text through every chat reader.
pub mod provider {
    pub use ckanban_board_ais::provider::*;
    #[cfg(test)]
    mod leak_tests;
    #[cfg(test)]
    mod replay_tests;

    /// Gives the provider layer Codex, Gemini and Grok (its AI table, `registry.rs` in the base crate). The program
    /// calls it first thing in `main`; until then the board knows Claude only. Calling it again does nothing.
    pub fn install_ais() {
        ckanban_board_ais::install();
    }
}

/// Dreaming: the nightly run that improves what the teammates know, its records, Undo and web API.
pub mod dreaming;
pub mod history;

/// The Chat page: one ongoing chat per teammate for all boards, and the news of the tickets it handed out.
pub mod chatpage;

/// A teammate's jobs, where it is right now, and deleting it with a hand-over.
pub mod teammates;

/// Tickets (`ckanban-board-data`), plus the wiring of the board's services into the ticket writer (`wiring.rs`).
pub mod tickets {
    pub use ckanban_board_data::tickets::*;
    pub mod wiring;
}

// Dependencies of later tasks, added once by R0 so parallel tasks don't each change Cargo.toml and Cargo.lock:
// referenced here so the build doesn't warn until a task uses them (then remove its line).
use arc_swap as _;
