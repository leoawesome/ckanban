//! Teammates as runs use them: who sits at a ticket's desk and so which model and effort its run gets,
//! and the one kept answer to "who can work now".
//!
//! - `at_desk` is `Tickets::at_desk` with the board's teammates (`Team::who`). A run takes what its ticket says first,
//!   then the teammate's row, then the board's older setting (the same value, `team::ai_rows` keeps them equal).
//! - `work`: worked out once per limit-watcher pass (30 s) from what the board already keeps (the AIs' probe, the
//!   saved usage, the sign-in check's last answer), and at once when an AI was probed again
//!   or a sign-in changed. Reading it is a lock and a map look-up, so cards and lists may ask for every teammate.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::RunLoop;
use crate::index::ticket::Tk;
use crate::provider::choice::AiInfo;
use crate::provider::PROVIDER_IDS;
use crate::team::ai::Work;
use crate::team::ai_rows::runs_on;
use crate::team::presets::{ai_of, own_prompt};
use crate::team::who::Who;

/// Who sits at a ticket's desk, with its row, its AI settled (`runs_on`); None: the ticket names a teammate that was
/// deleted.
#[derive(Debug, Clone, PartialEq)]
pub struct AtDesk {
    pub name: String,
    pub row: Option<Map<String, Value>>,
}

fn on_ai(row: &Map<String, Value>, ai: &str) -> bool {
    row.get("provider").and_then(Value::as_str) == Some(ai)
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct WorkNow {
    ais: HashMap<&'static str, Work>,
}

pub type WorkKey = (Option<std::time::Instant>, u64, Option<std::time::SystemTime>);

fn work_now(ais: &[AiInfo]) -> WorkNow {
    let mut out = WorkNow::default();
    for id in PROVIDER_IDS {
        out.ais.insert(id, Work::of(ais.iter().find(|a| a.id == id), id));
    }
    out
}

impl WorkNow {
    pub fn of(&self, ai: &str) -> Work {
        self.ais.get(ai).cloned().unwrap_or_else(|| Work::of(None, ai))
    }
}

impl RunLoop {
    /// The board's teammates with its default one, from memory. None without a team (tests) or before the board has
    /// its first teammate.
    pub fn who(&self, slug: &str) -> Option<Arc<Who>> {
        self.team.get().map(|t| t.who(slug)).filter(|w| w.personal || !w.rows.is_empty())
    }

    /// Who sits at ticket `t`'s desk (`Tickets::at_desk`). None: the board has no teammates yet. For a list of
    /// tickets take `who` once and ask `tickets.at_desk` for each.
    pub fn at_desk(&self, slug: &str, t: &Tk) -> Option<AtDesk> {
        self.at_desk_with(slug, t, self.profile(slug).as_ref())
    }

    /// The handle of who sits at `t`'s desk, from memory; on a board without teammates the AI's id.
    pub fn sits_at(&self, slug: &str, t: &Tk, profile: &Map<String, Value>) -> String {
        self.tickets.index.people(slug).sits(&self.tickets.list(slug), t, profile)
    }

    fn at_desk_with(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>) -> Option<AtDesk> {
        let who = self.who(slug)?;
        self.tickets.at_desk(slug, t, profile, &who).map(|s| AtDesk { name: s.name, row: s.row.map(|r| self.settled(r)) })
    }

    /// The row as it runs now: an older one saved without an AI gets the one the teammates list shows.
    pub(super) fn settled(&self, row: &Map<String, Value>) -> Map<String, Value> {
        if row.get("provider").and_then(Value::as_str).is_some() {
            return row.clone();
        }
        runs_on(row, &self.ai_infos())
    }

    /// The teammate whose model, effort a run of `t` on `ai` takes: the one at its desk, or that AI's own
    /// when the desk's runs on another AI (the ticket was handed over) or is gone.
    pub(super) fn desk_row(&self, slug: &str, t: &Tk, profile: Option<&Map<String, Value>>, ai: &str) -> Option<Map<String, Value>> {
        let who = self.who(slug)?;
        // The ticket already captured this bot's settings.
        if who.personal && t.s("teammate").is_some_and(crate::team::memory::personal_id) {
            return None;
        }
        let seat = self.tickets.at_desk(slug, t, profile, &who).and_then(|s| s.row).map(|r| self.settled(r)).filter(|r| on_ai(r, ai));
        seat.or_else(|| (!who.personal).then(|| who.of_ai(ai).cloned()).flatten())
    }

    /// The run instructions of the teammate at `t`'s desk: who it is, then the prompt saved on the ticket, else its row's
    /// while it has its own (an AI's own teammate has none until the user writes some).
    pub(super) fn desk_instructions(&self, slug: &str, t: &Tk) -> Option<String> {
        if t.s("teammate").is_some_and(|n| !n.is_empty()) {
            return super::prompt::teammate_instructions(t).or_else(|| t.s("teammate").map(super::prompt::desk_words));
        }
        let seat = self.at_desk(slug, t)?;
        Some(match seat.row.as_ref().and_then(own_prompt) {
            Some(p) => super::prompt::teammate_words(&seat.name, &p),
            None => super::prompt::desk_words(&seat.name),
        })
    }

    /// What ticket `t` keeps when its first conversation starts on `ai`: the teammate at its desk with its prompt,
    /// unless that is the AI's own teammate (then the AI alone finds it, also after a rename). Without it, a ticket
    /// that followed the default would change desks once another teammate is the default.
    pub(super) fn desk_mark(&self, slug: &str, t: &Tk, ai: &str) -> Map<String, Value> {
        let mut out = Map::new();
        if t.s("teammate").is_some_and(crate::team::memory::personal_id)
            && let Some(change) = self.who(slug).and_then(|w| crate::index::desk::agent_change(t, &w))
            && change["provider"] == ai
        {
            return change;
        }
        if t.s("teammate").is_some_and(|n| !n.is_empty()) {
            return out;
        }
        if let Some(AtDesk { name, row: Some(row) }) = self.at_desk(slug, t)
            && on_ai(&row, ai)
            && ai_of(&row) != Some(ai)
        {
            out.insert("teammate".into(), json!(name));
            // A rename after this moment is that teammate's, one before it somebody else's (`Who::at_desk`).
            out.insert("teammateAt".into(), json!(ckanban_core::time::iso(ckanban_core::time::now_ms())));
            out.insert("teammatePrompt".into(), json!(own_prompt(&row)));
        }
        out
    }

    pub fn work(&self, ai: &str) -> Work {
        let kept = self.work_now.lock().clone();
        match kept {
            Some((k, w)) if k == self.work_key() => w.of(ai),
            _ => self.refresh_work().of(ai),
        }
    }

    fn work_key(&self) -> WorkKey {
        let saved = std::fs::metadata(self.root.join("usage-last.json")).and_then(|m| m.modified()).ok();
        (self.catalog.get().and_then(|c| c.probed_at()), self.claude_login().map(|c| c.changes()).unwrap_or(0), saved)
    }

    /// Works the kept answer out again (the limit watcher's pass, or the first question after a change). Blocking: the saved usage file.
    pub(super) fn refresh_work(&self) -> Arc<WorkNow> {
        let key = self.work_key();
        let w = Arc::new(work_now(&self.ai_infos()));
        *self.work_now.lock() = Some((key, w.clone()));
        w
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ai(id: &'static str, ready: bool, at_limit: bool) -> AiInfo {
        AiInfo { id, ready, why: None, at_limit, reset_at: at_limit.then(|| "2030-01-01T14:00:00.000Z".to_string()), models: vec![] }
    }

    #[test]
    fn other_ais_rest_at_their_limit_or_say_what_is_missing() {
        let w = work_now(&[ai("claude", true, true), ai("codex", true, true), ai("gemini", false, false)]);
        assert!(!w.of("claude").can);
        assert_eq!(w.of("codex"), Work::no("Codex is out of usage.", Some("2030-01-01T14:00:00.000Z".into())));
        assert_eq!(w.of("gemini"), Work::no("Gemini isn't signed in.", None));
        assert_eq!(w.of("grok"), Work::no("Grok isn't installed on this Mac.", None));
        let w = work_now(&[ai("claude", false, false)]);
        assert_eq!(w.of("claude"), Work::no("Claude isn't signed in.", None));
    }
}
