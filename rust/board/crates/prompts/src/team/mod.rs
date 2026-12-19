//! R11b: the team (`src/huddle/`): teammates (huddle role presets), squads (huddle templates), role notes, teammate
//! and squad proposals, the squad save plan, the "Save as squad…" prompt, the plan review file, and the team routes
//! of board mode.
//!
//! - `presets`, `templates`, `layers`: the three levels (built-in, global, board) and their checks.
//! - `ai`: a teammate's AI, model and effort, settled on save and read; `gallery`: the built-ins as a gallery the board
//!   adds teammates from.
//! - `who`: a board's teammates in memory, its default one, and who sits at a ticket's desk; `ai_rows`: the AIs' own
//!   teammates (`aiOf`) and the older board settings that follow them; `moving`: the one-time move that made them on
//!   older boards; `people`: `GET /teammates`; `first`: the first teammate, made at setup.
//! - `roster`: roster checks shared with the huddle start (R11a).
//! - `notes`: role notes files and lessons.
//! - `proposal`, `squad`: propose_teammate and propose_squad cards, saving a squad, "Save as squad…".
//! - `plan_review`: `outputs/huddles/<id>/proposal.md`.
//! - `store`: the files and operations (`Team`); `routes`: the HTTP routes over it.
//!
//! The built-in teammates and squads, and the long texts, are `builtins.json`, written by Bun's
//! `test/rust-team-fixtures.test.ts` from `BUILTIN_PRESETS` and `BUILTIN_TEMPLATES`, so they can't drift: that test
//! fails when Bun's change and the file differ. `tests/fixtures/team.json` is the fixture table of every pure helper.

pub use ckanban_board_base::team::jsv;
pub mod ai;
pub mod ai_rows;
pub mod bot_activity;
pub mod bots;
pub mod first;
pub mod gallery;
pub mod handed_on;
pub mod jobs;
pub mod kept;
pub mod layers;
pub mod memory;
pub mod moving;
pub mod notes;
pub mod people;
pub mod plan_review;
pub mod presets;
pub mod removal;
pub mod proposal;
pub mod room;
pub mod roster;
pub mod routes;
pub mod seats;
mod seats_back;
pub mod squad;
pub mod store;
pub mod templates;
pub mod who;

use std::sync::LazyLock;

use serde::Deserialize;

pub use store::{Fail, LearningCards, Team, TicketCards};

use jsv::Obj;

/// The texts shipped as they are.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Texts {
    pub generic_squad_system: String,
    pub generic_squad_timeout_ms: u64,
    pub auto_review_findings: String,
    pub auto_review_read_only: String,
}

pub struct Builtins {
    pub presets: Vec<Obj>,
    pub templates: Vec<Obj>,
    pub texts: Texts,
}

static BUILTINS: LazyLock<Builtins> = LazyLock::new(|| {
    let v = ckanban_core::datafile::parse_json(include_str!("builtins.json")).expect("team/builtins.json is JSON");
    let list = |k: &str| -> Vec<Obj> { v[k].as_array().expect("a list").iter().map(|x| x.as_object().expect("an object").clone()).collect() };
    Builtins {
        presets: list("presets"),
        templates: list("templates"),
        texts: serde_json::from_value(v["texts"].clone()).expect("team/builtins.json texts"),
    }
});

/// The built-in teammates, squads and texts.
pub fn builtins() -> &'static Builtins {
    &BUILTINS
}
