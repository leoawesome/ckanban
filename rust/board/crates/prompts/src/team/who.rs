//! Who works where: a board's teammates with its default one and the teammates its small jobs belong to, kept in
//! memory (`Team::who`), and the one answer to "who sits at this ticket's desk" (`Who::at_desk`).
//!
//! - Every AI in use has an ordinary teammate (`aiOf`: "claude", "codex"...). A ticket, schedule or chat that only
//!   knows an AI id means that teammate.
//! - The default: the board's `defaultTeammate` (`profile.json`), else the one for all boards (`teammates.json`
//!   `default`), else the teammate of the board's AI. None before the first teammate exists (a new data folder): the
//!   board then works on its AI settings alone.
//! - At a ticket's desk: its own `teammate`, else the teammate of the AI it is on or picked, else the default. Worked
//!   out when reading; old tickets are never rewritten.
//!
//! `Who` is plain data: asking it about a ticket reads nothing, so a list of thousands of tickets takes it once.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use ckanban_core::datafile::parse_json;
use serde_json::{Map, Value};

use super::jsv::Obj;
use super::presets;
use crate::provider::CLAUDE;
use crate::provider::choice::ai_id;

/// `teammates.json` in the data folder: `{ default, jobs: { alerts, small } }`, for all boards.
pub const TEAMMATES_FILE: &str = "teammates.json";
/// The board's own default teammate, in its `profile.json`.
pub const DEFAULT_KEY: &str = "defaultTeammate";
/// The board's own teammates for jobs (`{ small }`), in its `profile.json`.
pub const JOBS_KEY: &str = "teammateJobs";
/// The jobs a teammate has besides its tickets and schedules: telling the user what needs them, and the small jobs
/// (lessons, simpler words, explanations, related tickets).
pub const JOBS: [&str; 2] = ["alerts", "small"];

/// Who sits at a ticket's desk.
#[derive(Debug, Clone, PartialEq)]
pub struct Seat<'a> {
    /// The teammate's handle.
    pub name: String,
    /// Its row as saved (with `source`); None: the ticket names a teammate the board no longer has (`Who::known`).
    pub row: Option<&'a Obj>,
}

#[derive(Debug, Clone, Default)]
pub struct Who {
    /// The user's teammates on this board (all boards' and its own, merged), as saved.
    pub rows: Vec<Obj>,
    pub personal: bool,
    /// Immutable upgrade identities, including hidden bots. Never inferred from current settings.
    pub origins: std::collections::BTreeMap<String, String>,
    /// The permanent IDs that don't float as a chat until the user turns them on.
    pub starts_off: std::collections::BTreeSet<String>,
    /// The person's own teammates the upgrade brought along: (a board's own?, the name then) -> the permanent ID. Only
    /// this board's and those for all boards, so a name never finds another board's teammate.
    pub(super) brought: std::collections::BTreeMap<(bool, String), String>,
    pub archive: Vec<Obj>,
    /// Deleted ones with a permanent ID, to name them on old work (`known`). Never in `get`: nothing works as one.
    pub gone: Vec<Obj>,
    pub bot_error: Option<String>,
    pub unresolved_default: bool,
    default: Option<String>,
    // Only new work follows the core. Old desks and jobs still resolve their original defaults.
    pub core_agent: Option<String>,
    pub board_override: Option<String>,
    pub core_revision: u64,
    jobs: Map<String, Value>,
    /// The board isn't moved to the one list yet, or its teammates can't be read (`waiting`).
    waiting: bool,
}

fn text<'a>(m: Option<&'a Map<String, Value>>, k: &str) -> Option<&'a str> {
    m.and_then(|m| m.get(k)).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn name_of(p: &Obj) -> &str {
    p.get("name").and_then(Value::as_str).unwrap_or("")
}

impl Who {
    /// `rows`: the board's own teammates, merged. `global`: `teammates.json`. `profile`: the board's settings.
    pub fn new(rows: Vec<Obj>, global: Option<&Map<String, Value>>, profile: Option<&Map<String, Value>>) -> Who {
        let has = |n: &&str| rows.iter().any(|r| name_of(r) == *n);
        let board_ai = text(profile, "provider").and_then(ai_id).unwrap_or(CLAUDE);
        let default = text(profile, DEFAULT_KEY)
            .filter(has)
            .or_else(|| text(global, "default").filter(has))
            .map(str::to_string)
            .or_else(|| of_ai(&rows, board_ai).map(|r| name_of(r).to_string()));
        let jobs_in = |m: Option<&Map<String, Value>>, k: &str| m.and_then(|m| m.get(k)).and_then(Value::as_object).cloned();
        let mut jobs = jobs_in(global, "jobs").unwrap_or_default();
        jobs.extend(jobs_in(profile, JOBS_KEY).unwrap_or_default());
        let core_agent = text(global, "coreAgent").filter(has).map(str::to_owned);
        // Older boards also have a mirrored AI default. Only a named teammate is a
        // personal choice. A null override explicitly opts back into inheritance.
        let legacy = || {
            if core_agent.is_none() || global?.get("keepNamedDefaults")?.as_bool() != Some(true) || profile?.contains_key("coreOverride") {
                return None;
            }
            let n = text(profile, DEFAULT_KEY)?;
            rows.iter().find(|r| name_of(r) == n && presets::ai_of(r).is_none()).map(|_| n)
        };
        let board_override = text(profile, "coreOverride").filter(has).or_else(legacy).map(str::to_owned);
        let core_revision = global.and_then(|g| g.get("coreRevision")?.as_u64()).unwrap_or_default();
        Who { rows, default, jobs, core_agent, board_override, core_revision, ..Default::default() }
    }

    /// A board whose older settings are still the only truth: the one-time move hasn't done it (yet), or its teammates
    /// file can't be read now. Its AIs have no teammates and there is no default, so runs, chats and guests work on the
    /// settings as before, and nothing is written over them. The user's own teammates are there.
    pub fn waiting(rows: Vec<Obj>) -> Who {
        Who { rows: rows.into_iter().filter(|r| presets::ai_of(r).is_none()).collect(), waiting: true, ..Default::default() }
    }

    /// A new ticket must save this seat, even if it matches the legacy board AI.
    pub fn starter(&self) -> Option<&str> {
        if self.unresolved_default {
            return None;
        }
        if self.personal {
            return self.board_override.as_deref().or(self.core_agent.as_deref()).filter(|id| self.choice(id).is_some());
        }
        let core = self.core_agent.as_deref()?;
        Some(self.board_override.as_deref().unwrap_or(core))
    }

    pub fn is_waiting(&self) -> bool {
        self.waiting
    }

    pub fn choice(&self, id: &str) -> Option<&Obj> {
        self.rows.iter().find(|r| name_of(r) == id)
    }
    /// Only the upgrade snapshot can link old work to a permanent ID.
    /// Hidden bots keep existing work, but are absent from choice().
    pub fn original(&self, ai: &str) -> Option<&Obj> {
        self.get(self.origins.get(ai)?)
    }
    /// None: it was deleted.
    pub fn owner_row<'a>(&'a self, row: &'a Obj) -> Option<&'a Obj> {
        if !self.personal || row.contains_key("botId") {
            return Some(row);
        }
        if self.gone_owner(row).is_some() {
            return None;
        }
        // One the upgrade brought along has a permanent ID. A role keeps its existing assignments under its old name.
        let own_board = row.get("source").and_then(Value::as_str) == Some("board");
        match presets::ai_of(row) {
            Some(ai) => self.original(ai),
            None => self.brought.get(&(own_board, name_of(row).to_string())).and_then(|id| self.get(id)).or(Some(row)),
        }
    }
    fn gone_id(&self, id: &str) -> Option<&str> {
        self.gone.iter().map(name_of).find(|n| *n == id)
    }
    /// The permanent ID of the deleted teammate an older row became. None: it is there, or never got one.
    pub fn gone_owner(&self, row: &Obj) -> Option<&str> {
        let own_board = row.get("source").and_then(Value::as_str) == Some("board");
        self.gone_id(match presets::ai_of(row) {
            Some(ai) => self.origins.get(ai)?,
            None => self.brought.get(&(own_board, name_of(row).to_string()))?,
        })
    }
    /// A teammate's row by its name or ID, also of a deleted one: only to show who it is.
    pub fn known(&self, name: &str) -> Option<&Obj> {
        self.get(name).or_else(|| self.gone.iter().find(|r| name_of(r) == name))
    }
    /// Deleted from the team: only old work names it. A hidden one isn't.
    pub fn is_deleted(&self, id: &str) -> bool {
        self.gone.iter().any(|r| name_of(r) == id)
    }
    /// The teammate a board setting names: by its ID, or by the name an older version saved there. Never for a name
    /// somebody types now, which may mean a newer teammate.
    pub fn saved_choice(&self, name: &str) -> Option<&Obj> {
        self.choice(name).or_else(|| {
            let row = self.owner_row(self.get(name).filter(|_| self.personal)?)?;
            self.choice(name_of(row)).filter(|r| r.contains_key("botId"))
        })
    }
    pub(super) fn replace_jobs(&mut self, global: Option<&Obj>, board: Option<&Obj>) {
        self.jobs = Who::new(vec![], global, board).jobs;
    }
    pub fn has_job(&self, job: &str) -> bool {
        self.jobs.get(job).is_some_and(Value::is_string)
    }
    pub fn get(&self, name: &str) -> Option<&Obj> {
        self.rows.iter().chain(&self.archive).find(|r| name_of(r) == name)
    }

    /// The teammate that is AI `ai`'s own (`aiOf`), also after a rename; a board's own version before the one for all
    /// boards.
    pub fn of_ai(&self, ai: &str) -> Option<&Obj> {
        of_ai(if self.personal { &self.archive } else { &self.rows }, ai)
    }

    /// The handle of AI `ai`'s own teammate, else the AI's id: whose memory a chat with that AI gets.
    pub fn name_of_ai(&self, ai: &str) -> String {
        if self.personal { self.original(ai).map(name_of).or_else(|| self.gone_id(self.origins.get(ai)?)).unwrap_or("").into() } else { self.of_ai(ai).map(name_of).unwrap_or(ai).into() }
    }

    /// The board's default teammate. None: the board has none yet.
    pub fn snapshot_default(&self) -> Option<&Obj> {
        self.get(self.default.as_deref()?)
    }

    pub fn default(&self) -> Option<&Obj> {
        self.owner_row(self.snapshot_default()?)
    }

    /// The teammate saved for `job` (`JOBS`) while it exists. Who does it in the end, with the rule on text from outside:
    /// `Team::job_of`.
    pub fn saved_job(&self, job: &str) -> Option<&Obj> {
        self.jobs.get(job).and_then(Value::as_str).and_then(|n| self.owner_row(self.get(n)?))
    }

    /// Whether teammates do `job` here: somebody was picked for it or there is a default. Else the board's older setting.
    pub fn staffs(&self, job: &str) -> bool {
        self.personal || self.default().is_some() || self.saved_job(job).is_some()
    }

    /// The saved teammate for `job`, else the default.
    pub fn job(&self, job: &str) -> Option<&Obj> {
        self.saved_job(job).or_else(|| self.default())
    }

    /// The teammate a ticket that got it at `since` (`teammateAt`, else when it was made) means by `name`: tickets keep
    /// the name they started with, so one renamed since (`renamedFrom`) comes before somebody new under the old name;
    /// for a newer ticket the name is as it reads.
    /// A board's own teammate of that name is never taken for one of all boards that had it.
    pub fn named(&self, name: &str, since: &str) -> Option<&Obj> {
        let own = |r: &Obj| r.get("source").and_then(Value::as_str) == Some("board");
        let exact = self.get(name);
        let was: Vec<(&str, &Obj)> =
            self.rows.iter().chain(&self.archive).flat_map(|r| presets::renamed_from(r).filter(|(n, _)| *n == name).map(move |(_, at)| (at, r))).collect();
        let then = was.iter().filter(|(at, r)| !since.is_empty() && since < *at && (own(r) || !exact.is_some_and(own))).min_by_key(|(at, _)| *at);
        then.map(|(_, r)| *r).or(exact).or_else(|| was.iter().max_by_key(|(at, _)| *at).map(|(_, r)| *r))
    }

    /// Who sits at the desk of ticket `t`. `ai`: the AI its conversation is on, or the one it (or its main ticket)
    /// picked; None when it only follows the board (`Tickets::picked_provider`). None: no teammate yet.
    pub fn at_desk(&self, t: &Map<String, Value>, ai: Option<&str>) -> Option<Seat<'_>> {
        if let Some(n) = text(Some(t), "teammate") {
            let at = text(Some(t), "teammateAt").or_else(|| text(Some(t), "createdAt")).unwrap_or("");
            let saved = self.named(n, at);
            let row = saved.and_then(|r| self.owner_row(r));
            let gone = || saved.and_then(|r| self.gone_owner(r));
            return Some(Seat { name: row.map(name_of).or_else(gone).unwrap_or(n).to_string(), row });
        }
        if self.personal {
            let id = match ai {
                Some(ai) => self.origins.get(ai).map(String::as_str),
                None => self.snapshot_default().and_then(|r| self.gone_owner(r)),
            };
            if let Some(id) = id.and_then(|id| self.gone_id(id)) {
                return Some(Seat { name: id.into(), row: None });
            }
        }
        if self.personal && ai.is_some() {
            return self.original(ai?).map(|r| Seat { name: name_of(r).into(), row: Some(r) });
        }
        let row = ai.and_then(|a| self.of_ai(a)).or_else(|| self.default())?;
        Some(Seat { name: name_of(row).to_string(), row: Some(row) })
    }
}

fn of_ai<'a>(rows: &'a [Obj], ai: &str) -> Option<&'a Obj> {
    let of = || rows.iter().filter(|r| presets::ai_of(r) == Some(ai));
    of().find(|r| r.get("source").and_then(Value::as_str) == Some("board")).or_else(|| of().next())
}

/// Reads `teammates.json` (missing or damaged: none).
pub fn read_global(root: &Path) -> Option<Map<String, Value>> {
    match parse_json(&std::fs::read_to_string(root.join(TEAMMATES_FILE)).ok()?)? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

/// A file as last read: its time and size (None: not there).
pub(super) type Stamp = Option<(SystemTime, u64)>;

pub(super) fn stamps(files: &[PathBuf]) -> Vec<Stamp> {
    files.iter().map(|f| std::fs::metadata(f).ok().and_then(|m| Some((m.modified().ok()?, m.len())))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn o(v: Value) -> Obj {
        v.as_object().cloned().unwrap()
    }

    fn rows() -> Vec<Obj> {
        vec![
            o(json!({ "name": "claude", "provider": "claude", "aiOf": "claude", "source": "global" })),
            o(json!({ "name": "hoot", "provider": "codex", "aiOf": "codex", "source": "global" })),
            o(json!({ "name": "reviewer", "provider": "codex", "source": "board" })),
        ]
    }

    fn at(w: &Who, t: Value, ai: Option<&str>) -> String {
        w.at_desk(&o(t), ai).unwrap().name
    }

    #[test]
    fn the_desk_is_the_ticket_s_teammate_then_its_ai_s_then_the_default() {
        let global = o(json!({ "default": "claude", "jobs": { "alerts": "claude", "small": "claude" } }));
        let w = Who::new(rows(), Some(&global), Some(&o(json!({ "defaultTeammate": "reviewer", "teammateJobs": { "small": "hoot" } }))));
        assert_eq!(at(&w, json!({ "teammate": "claude" }), Some("codex")), "claude");
        // Codex's teammate, also after a rename.
        assert_eq!(at(&w, json!({}), Some("codex")), "hoot");
        assert_eq!(at(&w, json!({}), None), "reviewer");
        // Gemini has no teammate: the default.
        assert_eq!(at(&w, json!({}), Some("gemini")), "reviewer");
        // One that was deleted keeps its name, with no row.
        let t = o(json!({ "teammate": "gone" }));
        assert_eq!(w.at_desk(&t, None), Some(Seat { name: "gone".into(), row: None }));
        assert_eq!((name_of(w.job("alerts").unwrap()), name_of(w.job("small").unwrap())), ("claude", "hoot"));
    }

    #[test]
    fn the_default_falls_back_to_the_board_s_ai_and_none_without_teammates() {
        let w = Who::new(rows(), None, Some(&o(json!({ "provider": "codex", "defaultTeammate": "gone" }))));
        assert_eq!(name_of(w.default().unwrap()), "hoot");
        let w = Who::new(Vec::new(), None, Some(&o(json!({ "provider": "codex" }))));
        assert!(w.default().is_none() && w.at_desk(&o(json!({})), Some("codex")).is_none() && w.job("small").is_none());
    }

    #[test]
    fn a_board_s_own_version_of_an_ai_comes_first() {
        let mut r = rows();
        r.push(o(json!({ "name": "cody", "provider": "claude", "aiOf": "claude", "source": "board" })));
        assert_eq!(name_of(Who::new(r, None, None).of_ai("claude").unwrap()), "cody");
    }

    #[test]
    fn personal_desks_use_only_proven_original_ids() {
        let mut w = Who::new(rows(), None, None);
        w.personal = true;
        w.archive = std::mem::take(&mut w.rows);
        w.rows.push(o(json!({"name":"permanent","botId":"permanent","provider":"grok"})));
        w.origins.insert("codex".into(), "permanent".into());
        assert_eq!(at(&w, json!({}), Some("codex")), "permanent");
        assert_eq!(at(&w, json!({"teammate":"hoot"}), None), "permanent");
        assert!(w.at_desk(&o(json!({})), Some("claude")).is_none());
        assert!(w.at_desk(&o(json!({})), Some("grok")).is_none());
    }
}
