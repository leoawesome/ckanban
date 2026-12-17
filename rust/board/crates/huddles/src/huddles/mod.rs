//! R11a and R11c: huddle rooms (`src/huddle/huddle.ts` and its `huddle-*.ts` parts, the `huddles` routes of
//! `src/api/huddles.ts`), behind board mode; fills `api::HuddleInfo`.
//!
//! - `model`: limits and pure helpers (mentions, who wakes, the board's own summary).
//! - `files`: the huddle files and message logs.
//! - `copies`: hand-ins from a helper's own copy of the folder (saving them aside, bringing them in).
//! - `service`: `Huddles`, the room; what runs (helpers, ticket replies) goes through `HuddleRunner`.
//! - R11c: `agents` (`Agents`, the board's `HuddleRunner`: helpers' runs, ticket sessions' replies, costs, close
//!   cleanup, shutdown and recovery), `auto` (auto huddles and the board's slot), `session` (a participant's session
//!   viewer, `huddle.session` events), `workspace` (helpers' copies and snapshots), `output_copies` (project copies
//!   left in outputs; report-only with `CKANBAN_RUST_DELETE=0`).
//! - `closing`: a finished huddle closes itself after its grace (`closeAt`), Keep open, the close line in the ticket's
//!   chat.
//! - `seat_ai`: a helper seat's AI, model and effort: saved against now, fallback, waits and pauses (pure rules); `seats`
//!   applies them to helper runs (wait and pause timers).
//! - `start`: how far each live huddle is when its host ticket's work starts (`live_for_start`).
//! - `meeting`: what the desk screens need of a meeting: who can come now and what it likely costs (`GET
//!   /tickets/:id/meeting/options`), starting with some or waiting for all, "4 of 6 done" and the merged list.
//! - `routes`: `/api/profiles/:p/huddles...`.

pub mod agents;
pub mod auto;
pub mod closing;
pub use ckanban_board_runloop::huddles::copies;
pub mod files;
pub mod meeting;
pub mod model;
pub mod output_copies;
pub mod routes;
pub mod seat_account;
pub mod seat_ai;
mod seats;
pub mod service;
pub mod session;
pub mod start;
pub use ckanban_board_runloop::huddles::workspace;

pub use agents::{AgentOptions, Agents};
pub use service::{AgentState, Caller, HuddleRunner, Huddles, NoRunner};
