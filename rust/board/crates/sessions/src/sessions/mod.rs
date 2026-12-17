//! R5: sessions and transcripts, ported from Bun (`src/runs/session-cache.ts`, `src/chat/chat-cache.ts`,
//! `chat-search.ts`, `src/core/changefeed.ts`). Fills `api::SessionInfo`.
//!
//! The shared half of chat history: everything here works on the common chat format (`provider::history`). Reading a
//! provider's own files (Claude's transcripts, sub-agents, workflows, tool calls) is the provider's
//! (`provider/claude/history/`), reached through `HistoryFiles`.
//!
//! Every shape Bun keeps as an object (a transcript entry, an agent, a workflow, a summary) is a `serde_json` map here,
//! built with its keys in the order Bun's object literals give them, so answers and the summaries file read the same.
//! Transcript parsing and file walks run off the async runtime (`spawn_blocking`), and a transcript is only read again
//! from where the last read stopped, or whole when its size, mtime or inode say it was replaced.

// The parsing half (js, cards, markers, text, settle, chat_cache, feed, cache, `Obj`) is in ckanban-board-base, under
// the same paths, so the providers' chat readers can use it.
pub use ckanban_board_data::sessions::{Obj, cache, cards, chat_cache, feed, js, markers, settle, text};

// The board's own meaning of text and tool calls (prompt markers, cards, mockups), for every provider (session-markers.ts).

// Chat search and settling sub-agent and workflow rows.
pub mod search;

// The parse cache, the conversations folder's change feed, the watcher and the routes.
pub mod ticket_files;
pub mod chat_index;
// A chat read from the board's own run log when the AI's own file is gone.
pub mod log_chat;
pub mod carry;
pub mod routes;
pub mod service;
pub mod watcher;

pub mod restart_receipts;
