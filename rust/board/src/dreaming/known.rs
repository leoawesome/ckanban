//! What the teammates know and use on a board now, as the numbered list the AI can point at (`k1`, `k2`...). An answer
//! names a line by its number, so it can only change what is on this list. Blocking; small files, each cut to a limit.

use std::collections::HashMap;

use ckanban_core::time::value_ms;
use serde_json::Value;

use super::read::{clip, clip_bytes, one_line};
use super::store::{DAY_MS, list, s};
use super::things::Thing;
use super::{Dreaming, change, guard, project};
use crate::extras::learner::DREAMING;
use crate::team::bots::{Page, Store};
use crate::team::memory;

/// One thing on the list.
#[derive(Clone, Debug, Default)]
pub struct Target {
    pub id: String,
    pub kind: String,
    /// It belongs to all boards.
    pub all: bool,
    /// None for a line of the memory.
    pub thing: Option<Thing>,
    /// What it is, as the user knows it.
    pub name: String,
    pub text: String,
    /// What else the AI should know: that it is off, its last error, that only a title is shown.
    pub note: String,
    /// A rule's text or a fact's id.
    pub line: Option<String>,
    /// The user's own words: a change of them becomes a ticket.
    pub users: bool,
    /// A line of this board's memory whose words Dreaming wrote: the user's newer words may take their place.
    pub dreamed: bool,
    /// Its note is a proof by itself (a schedule that keeps failing): when that error was written, 0 when nobody knows.
    pub proved: Option<f64>,
}

#[derive(Default)]
pub struct Known {
    pub targets: Vec<Target>,
    /// Colleagues share the project (or it can't be told).
    pub shared: bool,
    /// Names that may not go to all boards.
    pub names: guard::Names,
    /// The board's project folder isn't there.
    pub no_folder: bool,
}

/// Bytes of one text, of all texts of one kind, and of the whole list; a longer one is cut in the list, never in a change.
/// This list is most of what a night costs, so a night with little to read gets a shorter one (`Known::list`).
const ONE: usize = 6_000;
const RULES_FILE: usize = 45_000;
const KIND: usize = 30_000;
pub const LIST: usize = 130_000;
/// And of the memory in the reviewer's prompt.
const MEMORY: usize = 50_000;

/// The names of the boards (without `but`), of their folders, and the user's.
pub fn places(dir: &ckanban_core::DataDir, but: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in dir.list_profiles().unwrap_or_default().iter().filter(|p| p.slug() != but || but.is_none()) {
        let folder = p.record.str("path").and_then(|p| std::path::Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()));
        out.extend([p.slug().map(str::to_string), p.record.str("name").map(str::to_string), folder].into_iter().flatten());
    }
    out.extend(ckanban_core::home::user_name());
    out.retain(|n| !matches!(n.to_lowercase().as_str(), "work" | "home" | "personal" | "test" | "app" | "web" | "site" | "project" | "shop" | "main" | "docs"));
    out
}

/// Full names and their parts.
fn people(l: Vec<String>) -> Vec<String> {
    let parts: Vec<String> = l.iter().flat_map(|n| n.split_whitespace()).filter(|w| w.chars().count() > 2 && w.starts_with(char::is_uppercase)).map(str::to_string).collect();
    let mut out: Vec<String> = l.into_iter().chain(parts).collect();
    out.sort();
    out.dedup();
    out
}

impl Known {
    pub fn get(&self, id: &str) -> Option<&Target> {
        self.targets.iter().find(|t| t.id == id)
    }

    fn add(&mut self, t: Target) {
        let id = format!("k{}", self.targets.len() + 1);
        self.targets.push(Target { id, ..t });
    }

    /// The list for a prompt in `room` bytes, by kind, and how many of its texts aren't in it in full.
    pub fn list(&self, room: usize) -> (String, usize) {
        let whole = room.min(LIST);
        let of = |n: usize| n * whole / LIST;
        let mut out = String::new();
        let mut left: HashMap<&str, usize> = HashMap::new();
        let (mut head, mut cut) = ("", 0);
        for (i, t) in self.targets.iter().enumerate() {
            if out.len() > whole {
                let n = self.targets.len() - i;
                out += &format!("({n} more are not shown: the list is full)\n");
                return (out, cut + n);
            }
            if t.kind != head {
                head = &t.kind;
                out += &format!("\n## {}\n", match head {
                    "rule" => "Rules (every run gets all of them)",
                    "fact" => "Facts (a run sees the titles and opens what it needs)",
                    "file" => "Files",
                    "skill" => "Skills",
                    "teammate" => "Teammates' instructions",
                    "snippet" => "Snippets (texts the user inserts with @name)",
                    "squad" => "Squads (saved groups for meetings)",
                    "schedule" => "Schedules (tickets made on a timer)",
                    "automation" => "Automations (tickets made when something new is found)",
                    _ => "Alert rules (what the teammate that watches the alerts knows about the user)",
                });
            }
            let place = if t.all { "all boards" } else { "this board" };
            let who = if t.users { ", the user's own words" } else if t.dreamed { ", written by this nightly run" } else { "" };
            let note = if t.note.is_empty() { String::new() } else { format!(", {}", t.note) };
            let max = if t.name.ends_with("AGENTS.md") || t.name.ends_with("CLAUDE.md") { of(RULES_FILE) } else { of(ONE).max(400) };
            let room = left.entry(&t.kind).or_insert(of(KIND + if t.kind == "file" { RULES_FILE } else { 0 }));
            let text = clip_bytes(&t.text, max.min(*room).min(whole.saturating_sub(out.len())));
            *room = room.saturating_sub(text.len());
            cut += usize::from(text != t.text);
            let text = if text.is_empty() || text == "…" { if t.text.is_empty() { "(empty)".into() } else { "(text not shown)".into() } } else { text };
            let gap = if text.contains('\n') || text.chars().count() > 200 { "\n" } else { " " };
            out += &format!("[{}] {}({place}{who}{note}){gap}{text}\n", t.id, if t.name.is_empty() { String::new() } else { format!("{} ", t.name) });
        }
        (out, cut)
    }

    /// Titles and rules only, for the other prompts.
    pub fn memory(&self) -> String {
        let of = |k: &str| -> String { self.targets.iter().filter(|t| t.kind == k).map(|t| format!("[{}] ({}{}) {}\n", t.id, if t.all { "all boards" } else { "this board" }, if t.users { ", the user's own words" } else { "" }, if k == "fact" { format!("{}: {}", t.name, clip(&one_line(&t.text), 200)) } else { t.text.clone() })).collect() };
        clip_bytes(&format!("Rules:\n{}\nFacts:\n{}", of("rule"), of("fact")), MEMORY)
    }
}

/// Whether nobody but Dreaming ever wrote a line, by the memory's own log, back to when it was added: a line keeps its
/// author when the user changes it on the Memory page. What the log no longer has doesn't count. `fact`: its id; a rule has none.
fn dreamed(log: &[Value], board: &str, fact: Option<&str>, text: &str) -> bool {
    let mut now = text.to_string();
    for c in log.iter().rev().filter(|c| !c["undoneAt"].is_string()) {
        let (touched, last) = match fact {
            Some(id) => {
                let of = |side: &str| list(c, "edits").iter().filter(|e| s(e, "slug") == board && s(e, "role") == "facts").flat_map(|e| list(e, side)).find(|f| s(f, "id") == id).map(|f| s(f, "text").to_string());
                let (before, after) = (of("before"), of("after"));
                if after.as_ref().is_some_and(|a| *a != now) {
                    return false;
                }
                let touched = after.is_some();
                (touched, before)
            }
            None if s(c, "slug") == board && !matches!(s(c, "kind"), "removed" | "forgot") && s(c, "text") == now => (true, list(c, "old").first().and_then(Value::as_str).map(str::to_string)),
            None => (false, None),
        };
        if !touched {
            continue;
        }
        if s(c, "by") != DREAMING {
            return false;
        }
        match last {
            Some(t) => now = t,
            None => return s(c, "kind") == "added",
        }
    }
    false
}

impl Dreaming {
    pub(crate) fn known(&self, board: &str) -> Result<Known, String> {
        let dir = self.data();
        let mut k = Known::default();
        k.names.places = places(&dir, None);

        // The memory.
        let m = memory::load(&dir, board).map_err(|e| format!("the memory can't be read: {e}"))?;
        let log = memory::changes(&dir);
        for (all, shelf) in [(false, &m.board), (true, &m.all)] {
            for r in &shelf.rules {
                k.add(Target { kind: "rule".into(), all, text: r.text.clone(), line: Some(r.text.clone()), users: !change::mine(&r.by, r.older), dreamed: r.by == DREAMING && !all && dreamed(&log, board, None, &r.text), note: r.date.clone().unwrap_or_default(), ..Default::default() });
            }
        }
        for (all, shelf) in [(false, &m.board), (true, &m.all)] {
            for f in &shelf.facts {
                k.add(Target { kind: "fact".into(), all, name: f.title.clone(), text: f.text.clone(), line: Some(f.id.clone()), users: !change::mine(&f.by, f.older), dreamed: f.by == DREAMING && !all && dreamed(&log, board, Some(&f.id), &f.text), note: format!("topic {}", f.topic), ..Default::default() });
            }
        }
        self.known_files(&mut k, board);
        self.known_team(&mut k, board);
        self.known_timers(&mut k, board);
        for f in &self.d.helper.runner.settings.get().feedback {
            let thing = Thing { kind: "alert".into(), board: board.into(), all: true, id: s(f, "id").into(), ..Default::default() };
            k.add(Target { kind: "alert".into(), all: true, thing: Some(thing), name: "Alert rule".into(), text: s(f, "text").into(), users: s(f, "source") != "suggested", ..Default::default() });
        }
        Ok(k)
    }

    fn known_files(&self, k: &mut Known, board: &str) {
        let read = |p: &std::path::Path| std::fs::metadata(p).ok().filter(|m| m.len() <= project::FILE_MAX).and_then(|_| std::fs::read_to_string(p).ok());
        let own = crate::provider::claude::history::files::config_dir();
        if let Some(t) = read(&own.join("CLAUDE.md")).filter(|t| !t.trim().is_empty()) {
            k.add(Target { kind: "file".into(), all: true, name: "The user's own CLAUDE.md".into(), text: t, users: true, ..Default::default() });
        }
        let mut skills = Vec::new();
        match self.project(board) {
            Err(_) => (k.shared, k.no_folder) = (true, true),
            Ok(p) => {
                let folder = p.folder;
                let (shared, names) = project::look(&folder);
                k.shared = shared;
                k.names.people = people(names);
                if let Some(t) = read(&folder.join("CLAUDE.md")).filter(|t| !t.trim().is_empty() && t.trim() != "@AGENTS.md") {
                    k.add(Target { kind: "file".into(), name: "CLAUDE.md".into(), text: t, users: true, note: "in the project".into(), ..Default::default() });
                }
                for rel in project::files(&folder) {
                    let kind = if rel.ends_with("SKILL.md") { "skill" } else { "file" };
                    let thing = Thing { kind: kind.into(), board: board.into(), id: rel.clone(), ..Default::default() };
                    let t = Target { kind: kind.into(), thing: Some(thing), text: read(&folder.join(&rel)).unwrap_or_default(), name: rel, ..Default::default() };
                    if kind == "skill" { skills.push(t) } else { k.add(t) }
                }
            }
        }
        skills.into_iter().for_each(|t| k.add(t));
        let mut mine: Vec<_> = std::fs::read_dir(own.join("skills")).into_iter().flatten().flatten().collect();
        mine.sort_by_key(|e| e.file_name());
        for e in mine.iter().take(100).filter(|e| e.file_type().is_ok_and(|t| t.is_dir())) {
            let id = e.file_name().to_string_lossy().into_owned();
            if let Some(text) = read(&e.path().join("SKILL.md")) {
                let thing = Thing { kind: "skill".into(), board: board.into(), all: true, id: id.clone(), ..Default::default() };
                k.add(Target { kind: "skill".into(), all: true, thing: Some(thing), name: format!("Skill {id}"), text, ..Default::default() });
            }
        }
    }

    fn known_team(&self, k: &mut Known, board: &str) {
        let team = &self.d.team;
        let thing = |kind: &str, all: bool, id: &str, field: &str| Some(Thing { kind: kind.into(), board: board.into(), all, id: id.into(), field: field.into() });
        if team.personal_enabled() {
            let st = Store::new(&self.d.core.root);
            for b in st.list(Some(board)).map(|r| r.bots).unwrap_or_default() {
                for (all, page) in [(false, Page::BoardSoul(board)), (true, Page::Soul)] {
                    let text = st.get(&b.id, page).map(|d| d.text).unwrap_or_default();
                    if !all || !text.trim().is_empty() {
                        k.add(Target { kind: "teammate".into(), all, thing: thing("teammate", all, &b.id, ""), name: format!("@{}", b.profile.name), text, note: clip(&b.profile.does, 140), ..Default::default() });
                    }
                }
            }
        } else {
            for p in team.own_teammates(board) {
                let get = |x: &str| p.get(x).and_then(Value::as_str).unwrap_or("").to_string();
                let all = get("source") != "board";
                k.add(Target { kind: "teammate".into(), all, thing: thing("teammate", all, &get("name"), ""), name: format!("@{}", get("name")), text: get("prompt"), note: get("does"), ..Default::default() });
            }
        }
        for x in crate::tickets::files::list_snippets(&self.d.core.root, Some(board)) {
            let all = s(&x, "scope") == "global";
            k.add(Target { kind: "snippet".into(), all, thing: thing("snippet", all, s(&x, "id"), ""), name: format!("@{}", s(&x, "name")), text: s(&x, "text").into(), ..Default::default() });
        }
        for (all, l) in [(false, team.level_templates(Some(board))), (true, team.level_templates(None))] {
            for t in l {
                let get = |x: &str| t.get(x).and_then(Value::as_str).unwrap_or("").to_string();
                for field in ["description", "report", "hostRules"].iter().filter(|f| !get(f).is_empty()) {
                    k.add(Target { kind: "squad".into(), all, thing: thing("squad", all, &get("name"), field), name: get("label"), text: get(field), note: format!("its {field}"), ..Default::default() });
                }
            }
        }
    }

    fn known_timers(&self, k: &mut Known, board: &str) {
        let month = ckanban_core::time::now_ms() - 30.0 * DAY_MS;
        let list = self.d.core.index.list(board);
        // The board's tickets are in memory: what became of the ones a timer made this month.
        let made = |schedule: bool, id: &str| -> String {
            let of = |t: &crate::index::ticket::Tk| if schedule { t.s("scheduleId") == Some(id) } else { t.json.get("source").is_some_and(|x| s(x, "loopId") == id) };
            let l: Vec<_> = list.tickets.iter().filter(|t| of(t) && ckanban_core::time::parse_date(&t.created_at).is_some_and(|x| x > month)).collect();
            let n = |f: &dyn Fn(&crate::index::ticket::Tk) -> bool| l.iter().filter(|t| f(t)).count();
            if l.is_empty() { "no tickets in 30 days".into() } else { format!("{} tickets in 30 days, {} failed or blocked", l.len(), n(&|t| matches!(t.s("outcome"), Some("failed" | "blocked")))) }
        };
        let on = |o: &serde_json::Map<String, Value>| if o.get("enabled") == Some(&Value::Bool(true)) { "on" } else { "off" };
        for o in self.d.schedules.files.list_schedules(board) {
            let get = |x: &str| o.get(x).and_then(Value::as_str).unwrap_or("").to_string();
            let error = get("lastError");
            // The failed run's own time: an old error is no new proof.
            let failed = || self.d.schedules.files.history_tail(board, &get("id"), 1).0.iter().rev().find(|e| s(e, "kind") == "error").and_then(|e| value_ms(e.get("at"))).unwrap_or(0.0);
            let proved = (!error.is_empty()).then(failed);
            let note = format!("{}, runs at {}, {}{}", on(&o), get("cron"), made(true, &get("id")), if error.is_empty() { String::new() } else { format!(", last error: {}", clip(&one_line(&error), 300)) });
            let thing = Thing { kind: "schedule".into(), board: board.into(), id: get("id"), field: "body".into(), ..Default::default() };
            k.add(Target { kind: "schedule".into(), thing: Some(thing), name: get("name"), text: get("body"), proved, note, ..Default::default() });
        }
        for o in self.d.schedules.files.list_loops(board) {
            let get = |x: &str| o.get(x).and_then(Value::as_str).unwrap_or("").to_string();
            let error = get("lastError");
            let proved = (!error.is_empty()).then(|| o.get("lastFailure").and_then(|f| value_ms(f.get("at"))).unwrap_or(0.0));
            let note = format!("{}, {}{}", on(&o), made(false, &get("id")), if error.is_empty() { String::new() } else { format!(", last error: {}", clip(&one_line(&error), 300)) });
            let thing = Thing { kind: "automation".into(), board: board.into(), id: get("id"), ..Default::default() };
            k.add(Target { kind: "automation".into(), thing: Some(thing), name: get("name"), text: get("instructions"), proved, note, ..Default::default() });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A line the user changed is never Dreaming's own again, also after Dreaming added to it.
    #[test]
    fn a_line_the_user_touched_is_not_its_own() {
        let c = |by: &str, kind: &str, old: &str, new: &str| {
            let f = |t: &str| if t.is_empty() { json!([]) } else { json!([{ "id": "f_1", "text": t }]) };
            json!({ "by": by, "kind": kind, "slug": "b", "text": new, "old": if old.is_empty() { json!([]) } else { json!([old]) }, "undoneAt": null, "edits": [{ "role": "facts", "slug": "b", "before": f(old), "after": f(new) }] })
        };
        let own = |log: &[Value], text: &str| (dreamed(log, "b", None, text), dreamed(log, "b", Some("f_1"), text));
        let add = c("dreaming", "added", "", "A.");
        assert_eq!(own(&[add.clone()], "A."), (true, true));
        assert_eq!(own(&[add.clone(), c("dreaming", "edited", "A.", "B.")], "B."), (true, true));
        assert_eq!(own(&[add.clone(), c("you", "edited", "A.", "A. Never call.")], "A. Never call."), (false, false));
        assert_eq!(own(&[add.clone(), c("you", "edited", "A.", "A. Never call."), c("dreaming", "edited", "A. Never call.", "A. Never call. C.")], "A. Never call. C."), (false, false));
        assert_eq!(own(&[c("dreaming", "edited", "A.", "B.")], "B."), (false, false), "where it began is not in the log");
    }
}
