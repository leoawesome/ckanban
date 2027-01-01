//! R7a: the board run loop (`src/board/board.ts` and its parts `board-queue`, `board-devices`, `board-limits`,
//! `board-followups`, `board-recovery`, `board-types`; `src/usage/limit.ts`, `src/schedules/followup.ts`). Fills
//! `api::RunControl`, R2b's `families::PlanRuns`, the run half of `tickets::hooks::BoardHooks` and
//! `api::BoardActions`.
//!
//! - `types`: `ActiveRun["chat"]` (`Chat`) and `ChatOptions`.
//! - `rules`: the pure rules of `board-types.ts` (`chatFor`, `takesSlot`, `hasText`, `replayText`, `sessionMissing`...).
//! - `limit`: `usage/limit.ts` (when a usage limit resets, the day key, the clock text).
//! - `followup`: `schedules/followup.ts` and the `parseAt`/`formatAt` of `schedules/jobs.ts`.

pub mod account_note;
pub mod followup;
pub mod limit;
pub mod rules;
pub mod types;
pub mod writer;
pub mod board;
mod followups;
mod followup_wait;
mod followup_waits;
pub use followup_wait::PR_LOOK_MS;
mod limits;
#[cfg(test)]
mod test_board;
pub mod once;
pub mod done_check;
pub use ckanban_board_sessions::runloop::{ask_pass, handoff_summary, ideas, live_pass, restart_asked, snippet_offer};
pub mod try_it;
pub(crate) mod waiting;
pub mod prompt;
mod queue;
mod resting;
mod desk;
pub mod feature_time;
pub mod finish_time;
mod last_message;
pub mod look;
pub mod leaving;
pub mod seat;
mod recovery;
mod slots;
mod closing;
mod history;
pub mod undo;
mod review_size;
mod room;
pub mod tool_time;
pub mod text;
pub mod wiring;

pub use board::{ActiveRun, RunError, RunLoop, RunLoopDeps, RunLoopOptions};
pub mod ask;
pub mod aside;
pub mod guest;
mod guest_held;
pub mod send_file;
pub mod send_cards;
pub mod share;
pub mod routes;
pub mod branch;
mod chat_answer;
pub mod followwork;
pub mod handoff;
pub mod ai_wait;
pub mod online_wait;
pub mod teammate;
