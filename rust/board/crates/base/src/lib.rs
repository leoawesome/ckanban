//! `ckanban-board-base`: the bottom of the board's crates (rust/board/README.md has the map). The interfaces between
//! parts (`api`, `bus`, `events`), board mode, the AI providers, runs and their logs, the gate, and the JS-like helpers
//! and chat parsing that the providers need (the `sessions`, `prompts`, `team`, `index` and `chat` modules here hold
//! only those files; the crates above add the rest under the same paths).

pub mod activity;
pub mod api;
pub mod bus;
pub mod dryrun;
pub mod events;
pub mod lock;
pub mod mode;

pub mod gate; // R13
pub mod provider; // the AI provider layer
pub mod runs; // R3

// Parts of modules whose rest is in a crate above (same paths there).
pub mod chat;
pub mod index;
pub mod prompts;
pub mod sessions;
pub mod team;
pub mod tickets;
