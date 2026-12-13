//! The AIs other than Claude, as the provider layer reaches them. Codex, Gemini and Grok live in the crate
//! `ckanban-board-ais`, above this one (a change to one of them then rebuilds only that crate and the top one), so the
//! code here that picks by AI id (`Providers::new`, `history`, `all_chat_files`, `clean::rules_for`,
//! `terminal::resume_command`) looks them up in this table.
//!
//! The top crate fills it once at start (`ckanban_board::provider::install_ais`: the program's `main`, before any
//! command, the MCP server or the board starts; and the tests that need those AIs). Until then the board has Claude
//! only: every lookup of another id finds nothing, as for an id the board doesn't know.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use super::clean::TextRules;
use super::{ChatHistory, Provider};

/// One AI other than Claude: what the provider layer needs from it, by its id.
pub struct Ai {
    /// Its provider id (`CODEX`, `GEMINI`, `GROK`).
    pub id: &'static str,
    /// Makes its provider for ticket runs (its program from its `CKANBAN_*_BIN`, else its default name).
    pub provider: fn() -> Arc<dyn Provider>,
    /// Its chat history reader.
    pub history: fn() -> &'static dyn ChatHistory,
    /// Its text rules (`clean.rs`).
    pub text_rules: fn() -> &'static TextRules,
    /// Where its program is, from the configured name (`terminal.rs`).
    pub find: fn(&str) -> Option<PathBuf>,
}

static AIS: OnceLock<&'static [Ai]> = OnceLock::new();

/// Sets the table (the top crate at start). The first call wins; later ones do nothing.
pub fn set_ais(list: &'static [Ai]) {
    let _ = AIS.set(list);
}

/// Every AI other than Claude, in the order lists show them; empty until `set_ais`.
pub fn ais() -> &'static [Ai] {
    AIS.get().copied().unwrap_or(&[])
}

/// The AI with this id, if the table has it (never Claude).
pub fn ai(id: &str) -> Option<&'static Ai> {
    ais().iter().find(|a| a.id == id)
}
