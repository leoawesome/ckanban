//! `ckanban-board-ais`: the AIs other than Claude (rust/board/README.md has the map). Codex (`provider/codex/`), and
//! Gemini and Grok (`provider/gemini/`, `provider/grok/`) over the shared ACP client (`provider/acp/`). They sit above
//! the base crate, so a change to one of them rebuilds only this crate and the top one. The provider layer in base
//! reaches them through its AI table (`provider::registry`), which the top crate fills from `AIS` at start
//! (`ckanban_board::provider::install_ais`).
//!
//! `provider` here is base's `provider` with the four folders added, so their `super::`/`crate::provider::` paths
//! mean what they meant in base.

pub mod provider {
    pub use ckanban_board_base::provider::*;

    pub mod acp;
    pub mod codex;
    pub mod gemini;
    pub mod grok;
}

pub use ckanban_board_base::{runs, sessions, tickets};

use std::sync::Arc;

use ckanban_board_base::provider::registry::Ai;
use ckanban_board_base::provider::{ChatHistory, CODEX, GEMINI, GROK, Provider};
use provider::{acp, codex, gemini, grok};

/// Codex, Gemini and Grok, in the order lists show them (after Claude).
pub static AIS: [Ai; 3] = [
    Ai {
        id: CODEX,
        provider: || Arc::new(codex::CodexProvider::from_env()) as Arc<dyn Provider>,
        history: || &codex::history::CodexHistory as &'static dyn ChatHistory,
        text_rules: || &codex::TEXT_RULES,
        find: codex::setup::find,
    },
    Ai {
        id: GEMINI,
        provider: || Arc::new(acp::AcpProvider::new(gemini::GeminiDialect::from_env())) as Arc<dyn Provider>,
        history: || &gemini::history::GeminiHistory as &'static dyn ChatHistory,
        text_rules: || &gemini::TEXT_RULES,
        find: gemini::find,
    },
    Ai {
        id: GROK,
        provider: || Arc::new(acp::AcpProvider::new(grok::GrokDialect::from_env())) as Arc<dyn Provider>,
        history: || &grok::history::GrokHistory as &'static dyn ChatHistory,
        text_rules: || &grok::TEXT_RULES,
        find: grok::find,
    },
];

/// Gives the provider layer these AIs (`provider::registry::set_ais`; the first call wins, later ones do nothing).
pub fn install() {
    ckanban_board_base::provider::registry::set_ais(&AIS);
}
