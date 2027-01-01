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

/// The handle a run is told as its own; "": the teammate is gone (`there` false) or has none.
fn told_handle(team: Option<&Who>, key: &str, there: bool) -> String {
    if there { super::seat::display_handle(team, key) } else { String::new() }
}

/// What the teammate's row says it does. "" for none, and for the line every AI's own teammate starts with: it says
/// nothing the run doesn't know.
pub(super) fn job_line(row: Option<&Map<String, Value>>) -> &str {
    row.and_then(|r| r.get("does")).and_then(Value::as_str).map(str::trim).filter(|d| *d != crate::team::ai_rows::AI_DOES).unwrap_or("")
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

    /// The run instructions of the teammate at `t`'s desk: who it is and its one-line job, then the prompt saved on the ticket, else its row's
    /// while it has its own (an AI's own teammate has none until the user writes some).
    pub(super) fn desk_instructions(&self, slug: &str, t: &Tk) -> Option<String> {
        let who = self.who(slug);
        let seat = self.at_desk(slug, t);
        if let Some(key) = t.s("teammate").filter(|n| !n.is_empty()) {
            // Without a list of teammates (`who` None) nothing says the named one is gone.
            let (key, there) = seat.as_ref().map_or((key, true), |s| (s.name.as_str(), s.row.is_some()));
            let handle = told_handle(who.as_deref(), key, there);
            let job = job_line(seat.as_ref().and_then(|s| s.row.as_ref()));
            return super::prompt::teammate_instructions(t, &handle, job).or_else(|| Some(super::prompt::desk_words(&handle, job)));
        }
        let seat = seat?;
        let handle = told_handle(who.as_deref(), &seat.name, seat.row.is_some());
        let job = job_line(seat.row.as_ref());
        Some(match seat.row.as_ref().and_then(own_prompt) {
            Some(p) => super::prompt::teammate_words(&handle, job, p),
            None => super::prompt::desk_words(&handle, job),
        })
    }

    /// What ticket `t` keeps when its first conversation starts on `ai`: the teammate at its desk with its prompt,
    /// unless that is the AI's own teammate (then the AI alone finds it, also after a rename). Without it, a ticket
    /// that followed the default would change desks once another teammate is the default.
    pub(super) fn desk_mark(&self, slug: &str, t: &Tk, ai: &str) -> Map<String, Value> {
        let mut out = Map::new();
        if (t.s("teammate").is_some_and(crate::team::memory::personal_id) || crate::index::desk::names_removed(t))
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
    fn a_run_is_told_its_handle_never_the_id() {
        let row = |v: Value| v.as_object().cloned().unwrap();
        let (id, bare) = ("c7".repeat(16), "d8".repeat(16));
        let team = |handle: &str| Who::new(vec![row(json!({ "name": id, "handle": handle })), row(json!({ "name": bare })), row(json!({ "name": "scout" }))], None, None);
        let first = |w: &Who, key: &str, prompt: Option<&str>| {
            let handle = told_handle(Some(w), key, w.get(key).is_some());
            let s = match prompt {
                Some(p) => crate::runloop::prompt::teammate_words(&handle, "", p),
                None => crate::runloop::prompt::desk_words(&handle, ""),
            };
            assert!(!s.contains(&id) && !s.contains(&bare) && !s.contains("@,") && !s.contains("@)"), "{s}");
            s
        };
        let w = team("claude");
        assert!(first(&w, &id, None).starts_with("# You are @claude\n"));
        let own = first(&w, &id, Some("Be brief."));
        assert!(own.starts_with("# You are @claude\n") && own.ends_with("\n\nYour instructions as @claude:\n\nBe brief."), "{own}");
        // Renamed: the new handle. An older board's key is the handle.
        assert!(first(&team("fox"), &id, None).starts_with("# You are @fox\n"));
        assert!(first(&w, "scout", None).starts_with("# You are @scout\n"));
        // Deleted, or without a handle: plain words.
        for key in [&"e9".repeat(16), &bare, "gone"] {
            let s = first(&w, key, Some("Be brief."));
            assert!(s.starts_with("# You are one of the board's teammates\n") && s.ends_with("\n\nYour instructions:\n\nBe brief.") && !s.contains("You are @"), "{s}");
        }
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
