//! R2a: ticket writes (plan 2.2, 7 row "R2a"). Create, update, delete, move; comments; run rights; saved keys masked
//! in comments as they are written (answers are masked by the server); attachments, avatars, snippets; the card
//! routes; profiles POST, PATCH, DELETE and detect-setup. The only code that writes `ticket.md` in board mode.
//!
//! - `writer`: `Tickets`, the board's write API (store writes, the index kept current, events).
//! - `huddle_gate`: starting work on a ticket that hosts a live huddle (close a finished one, else ask or refuse).
//! - `hooks`: what later steps (R2b, R6, R7a, R9, R10, R11a, R13) plug in; stand-ins until then.
//! - `rights`: who may change which ticket (`runRights`).
//! - `routes`: the HTTP routes; `profiles`: the board routes; `board_order`: the user's own order of the
//!   boards; `files`: attachments, avatars, snippets; `norm`: tags, titles, slugs, models; `shared_files`: deleting a ticket keeps the pasted files another ticket or a chat still refers to.
//! - `chat_page`: what the Chat page hears of (a chat handed a ticket out, the user moved one).
//! - `task_who`: who does a new task ("Who does tasks") and on which model.
//! - `run_choice`: the model and effort of a ticket's runs: checking the ones named for a task, and what to show.
//! - `send_cards`: messages an AI has ready for someone else (`offer_message`): the cards, what was approved, Always OK,
//!   the sent record.
//! - `sent_ids`: a message or a new ticket the page repeats goes in once.
//! - `review`: the Changes tab's sent line comments (`review`) and the answers that mark them fixed or open.

pub mod chat_page;
mod board_order;
pub mod files;
pub mod from_link;
pub mod hooks;
pub mod huddle_gate;
pub mod look;
pub mod norm;
pub mod profiles;
pub mod proposal_write;
pub mod review;
pub mod rights;
pub mod routes;
pub mod run_choice;
pub mod send_cards;
pub mod sent_ids;
pub mod shared_files;
pub mod snooze;
pub mod start;
pub mod task_who;
pub mod upper_routes;
pub mod writer;
