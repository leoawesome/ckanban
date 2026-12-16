//! The team's files and the operations the team routes call (`Huddles.savePreset`, `deletePreset`, `saveTemplate`,
//! `deleteTemplate`, `saveSquad`, `notes`, `setNotes` and the `Store` readers and writers they use), with Bun's
//! checks, error texts and statuses.
//!
//! The files are small and read fresh on every call (no cache: the user may edit them by hand). Every change is a
//! read, merge and atomic write; one process-wide lock keeps two changes from interleaving (Bun's single event loop
//! did that). Calls block: the server runs them in `spawn_blocking`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ckanban_core::DataDir;
use ckanban_core::claude_accounts::Accounts;
use ckanban_core::datafile::{Replace, formats, parse_json, write_json, write_text};
use ckanban_core::layout::Level as FileLevel;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};

use super::ai::{self, AiSource};
use super::gallery;
use super::jsv::{self, Obj};
use super::layers::{self, Level};
use super::notes::{self, Note, RoleNotes, Scope};
use super::presets::{self, preset_name};
use super::seats;
use super::squad;
use super::templates;
use crate::provider::choice::{self, AiInfo};

/// An error answer: HTTP status and Bun's message.
#[derive(Clone, Debug, PartialEq)]
pub struct Fail {
    pub status: u16,
    pub message: String,
}

impl Fail {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Fail { status, message: message.into() }
    }
}

/// Squad cards on tickets (a squad proposed in a ticket's chat): R2a's ticket writes fill this in.
pub trait TicketCards: Send + Sync {
    /// `store.getTicket(slug, id)` found it.
    fn exists(&self, slug: &str, id: &str) -> bool;
    /// Sets `squadCards[uuid] = state` on the ticket and emits its `ticket.updated`.
    fn mark_saved(&self, slug: &str, id: &str, uuid: &str, state: Value) -> Result<(), String>;
}

/// A huddle's proposed squad (under its Learnings): R11a's huddles fill this in.
pub trait LearningCards: Send + Sync {
    /// `this.learning(this.get(slug, hid), lid)`: the huddle exists and the learning waits (404 or 409 otherwise).
    fn check(&self, slug: &str, hid: &str, lid: &str) -> Result<(), Fail>;
    /// Marks the learning saved, with the squad's name and scope ("general" or "repo").
    fn mark_saved(&self, slug: &str, hid: &str, lid: &str, target: &str, scope: &str) -> Result<(), String>;
}

/// Why a card can't be marked yet: the part of the Rust board that owns it isn't in.
const NOT_YET: &str = "not in the Rust board yet";

/// One change at a time to the team's files, across every `Team` of this process.
static WRITES: Mutex<()> = Mutex::new(());

/// Called after a teammate is renamed: (old name, new name, the boards whose schedules may name it). Answers what it
/// changed ("<board>:<schedule id>"). The schedules crate sits above this one, so it hooks in here.
pub type RenameHook = Arc<dyn Fn(&str, &str, &[String]) -> Vec<String> + Send + Sync>;

pub struct Team {
    dir: DataDir,
    rename_hook: RwLock<Option<RenameHook>>,
    tickets: RwLock<Option<Arc<dyn TicketCards>>>,
    learnings: RwLock<Option<Arc<dyn LearningCards>>>,
    ais: RwLock<Option<Arc<dyn AiSource>>>,
}

/// A ticket card to mark saved: (ticket id, card uuid).
pub type TicketCard<'a> = (&'a str, &'a str);
/// A huddle learning to mark saved: (huddle id, learning id).
pub type LearningCard<'a> = (&'a str, &'a str);

/// `typeof v === "string"` for path parts: no folder walking through a name.
fn safe_part(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && !s.contains(['/', '\\', '\0'])
}

impl Team {
    pub fn new(root: &Path) -> Self {
        Team { dir: DataDir::new(root.to_path_buf()), rename_hook: RwLock::new(None), tickets: RwLock::new(None), learnings: RwLock::new(None), ais: RwLock::new(None) }
    }

    pub fn set_ticket_cards(&self, t: Arc<dyn TicketCards>) {
        *self.tickets.write() = Some(t);
    }

    /// What else a rename rewrites (a board's schedules that run as the teammate).
    pub fn set_rename_hook(&self, h: RenameHook) {
        *self.rename_hook.write() = Some(h);
    }

    pub fn set_learning_cards(&self, l: Arc<dyn LearningCards>) {
        *self.learnings.write() = Some(l);
    }

    /// Where the AIs' states come from (the run loop's readiness). Without one (tests, tools), `choice::offline_ais`.
    pub fn set_ais(&self, a: Arc<dyn AiSource>) {
        *self.ais.write() = Some(a);
    }

    /// Every AI as the board sees it now. Blocking (the first call may wait for the AIs' first probe).
    pub fn ais(&self) -> Vec<AiInfo> {
        let src = self.ais.read().clone();
        src.map(|s| s.ais()).unwrap_or_else(choice::offline_ais)
    }

    /// The board's settings (`profile.json`), for `huddleProvider`.
    fn profile_map(&self, slug: &str) -> Option<serde_json::Map<String, Value>> {
        self.dir.profile(slug).map(|p| p.record.0)
    }

    /// `store.getProfile(slug)` exists.
    pub fn has_board(&self, slug: &str) -> bool {
        safe_part(slug) && self.dir.profile(slug).is_some()
    }

    fn need_board(&self, slug: &str) -> Result<(), Fail> {
        if self.has_board(slug) { Ok(()) } else { Err(Fail::new(404, format!("board {slug} not found"))) }
    }

    fn level_file(&self, slug: Option<&str>, name: &str) -> PathBuf {
        match slug {
            None => self.dir.root.join(name),
            Some(s) => self.dir.profile_dir(s).join(name),
        }
    }

    /// `readList`: missing, unreadable or damaged: none.
    fn read_list(&self, file: &Path, clean: fn(Option<&Value>) -> Vec<Obj>) -> Vec<Obj> {
        let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
        clean(parse_json(&text).as_ref())
    }

    fn write_list(&self, file: &Path, list: &[Obj]) -> Result<(), Fail> {
        let v = Value::Array(list.iter().cloned().map(Value::Object).collect());
        write_json(file, &v, formats::HUDDLE_PRESETS).map_err(|e| Fail::new(500, e.to_string()))
    }

    // ---- teammates ----

    /// `Store.listHuddlePresets`: one level's (a board's, or the global ones with None).
    pub fn level_presets(&self, slug: Option<&str>) -> Vec<Obj> {
        self.read_list(&self.level_file(slug, "huddle-presets.json"), presets::clean_presets)
    }

    /// `Huddles.presets`: built-ins merged with the global ones and the board's, as saved. Huddles still find a
    /// built-in here by name; the Team list shows `teammates`.
    pub fn presets(&self, slug: &str) -> Vec<Obj> {
        presets::merge_presets(&self.level_presets(None), &self.level_presets(Some(slug)))
    }

    /// `presets` with every teammate's AI settled for this board now (`ai::resolve`: an old one with none gets one;
    /// built-ins get the gallery's). What a huddle runs a teammate with.
    pub fn resolved_presets(&self, slug: &str) -> Vec<Obj> {
        let ais = self.ais();
        self.presets(slug).into_iter().map(|p| Self::shown(p, &ais)).collect()
    }

    /// One teammate as lists show it: its AI settled, the gallery entry it was made from, the first sentence of its
    /// prompt (`about`).
    fn shown(mut p: Obj, ais: &[AiInfo]) -> Obj {
        ai::resolve(&mut p, ais);
        // Its Claude account: null (any with usage left) when it picked none.
        if !p.contains_key("account") {
            p.insert("account".into(), Value::Null);
        }
        if jsv::nullish(p.get("gallery"))
            && let Some(g) = gallery::made_from(&p).filter(|_| p.get("name").and_then(Value::as_str) != Some(presets::MAIN_PRESET))
        {
            let g = g.to_string();
            p.insert("gallery".into(), Value::from(g));
        }
        // A teammate that still has its gallery entry's prompt reads as the entry's short line.
        let prompt = p.get("prompt").and_then(Value::as_str).unwrap_or("");
        let entry = gallery::made_from(&p).and_then(gallery::entry).filter(|e| e.get("prompt").and_then(Value::as_str) == Some(prompt));
        let about = entry.map(gallery::line).unwrap_or_else(|| presets::first_sentence(prompt));
        p.insert("about".into(), Value::from(about));
        p
    }

    /// The Team list: `@main` and the teammates the user has (global and this board's). Built-ins are gallery entries,
    /// not teammates; one the user changed (an old override) is the user's own teammate now, linked to its entry.
    pub fn teammates(&self, slug: &str) -> Vec<Obj> {
        let ais = self.ais();
        self.presets(slug)
            .into_iter()
            .filter(|p| p.get("source").and_then(Value::as_str) != Some("builtin") || p.get("name").and_then(Value::as_str) == Some(presets::MAIN_PRESET))
            .map(|mut p| {
                if p.get("name").and_then(Value::as_str) != Some(presets::MAIN_PRESET) {
                    p.insert("builtin".into(), Value::Bool(false));
                }
                Self::shown(p, &ais)
            })
            .collect()
    }

    fn preset_names(&self, slug: &str) -> Vec<String> {
        layers::names(&self.presets(slug))
    }

    /// `Huddles.savePreset`: add or change a preset at one level. Saving for every board drops this board's own
    /// version of it. The one shared save of the HTTP routes and the MCP tools: the teammate's AI, model and effort
    /// are settled and checked here (`ai::settle`).
    pub fn save_preset(&self, slug: &str, input: Option<&Value>, level: Option<&Value>) -> Result<Obj, Fail> {
        // The AIs first: the first read waits for their probe, which must not hold up every other team write.
        let ais = self.ais();
        let _w = WRITES.lock();
        self.save_preset_locked(slug, input, level, &ais)
    }

    fn save_preset_locked(&self, slug: &str, input: Option<&Value>, level: Option<&Value>, ais: &[AiInfo]) -> Result<Obj, Fail> {
        self.need_board(slug)?;
        let level = Level::of(level).ok_or_else(|| Fail::new(400, "scope must be board or global"))?;
        let global = self.level_presets(None);
        let board = self.level_presets(Some(slug));
        let lower = layers::lower_levels(presets::builtins(), &global, level);
        let (mut list, preset) =
            presets::save_preset(if level == Level::Global { &global } else { &board }, input, &lower, ais, &Accounts::load(&self.dir.root)).map_err(|e| Fail::new(400, e))?;
        let name = preset["name"].as_str().unwrap_or("").to_string();
        // When it was saved: a squad seat naming a gallery entry is filled by the teammate made from it edited last.
        let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
        if let Some(p) = list.iter_mut().find(|p| p["name"] == name.as_str()) {
            p.insert("updatedAt".into(), Value::from(now));
        }
        self.write_list(&self.level_file((level == Level::Board).then_some(slug), "huddle-presets.json"), &list)?;
        if level == Level::Global && layers::find(&board, &name).is_some() {
            let rest: Vec<Obj> = board.into_iter().filter(|p| p["name"] != name.as_str()).collect();
            self.write_list(&self.level_file(Some(slug), "huddle-presets.json"), &rest)?;
        }
        let saved = self.presets(slug).into_iter().find(|p| p["name"] == name.as_str()).ok_or_else(|| Fail::new(500, "the saved teammate is missing"))?;
        let mut saved = Self::shown(saved, ais);
        if name != presets::MAIN_PRESET {
            saved.insert("builtin".into(), Value::Bool(false));
        }
        Ok(saved)
    }

    // ---- the gallery ----

    /// `GET /teammate-gallery`: the gallery as this board sees it (`gallery::list`).
    pub fn gallery(&self, slug: &str) -> Result<Value, Fail> {
        self.need_board(slug)?;
        let ais = self.ais();
        let have = self.teammates(slug);
        Ok(gallery::list(&have, &ais, self.profile_map(slug).as_ref()))
    }

    /// Adds a teammate from gallery entry `entry`, at `level` (None: this board), with this board's default AI. A taken
    /// name gets a suffix (@designer-2). `added_by`: "review" or "squad" when an automatic review or squad adds it.
    /// Answers `{ teammate, scope, where }` (`where`: "this board" or "all boards", for the Undo toast; Undo is a plain
    /// `DELETE /huddle-presets/:name?scope=`). Takes the team's write lock: don't call it while holding it.
    pub fn add_from_gallery(&self, slug: &str, entry: &str, level: Option<Level>, added_by: Option<&str>) -> Result<Value, Fail> {
        let ais = self.ais();
        let _w = WRITES.lock();
        self.add_from_gallery_locked(slug, entry, level, added_by, &ais)
    }

    fn add_from_gallery_locked(&self, slug: &str, entry: &str, level: Option<Level>, added_by: Option<&str>, ais: &[AiInfo]) -> Result<Value, Fail> {
        self.need_board(slug)?;
        let e = gallery::entry(&preset_name(entry)).ok_or_else(|| Fail::new(404, format!("the gallery has no teammate \"{entry}\"")))?;
        if let Some(a) = added_by
            && !presets::ADDED_BY.contains(&a)
        {
            return Err(Fail::new(400, format!("addedBy must be one of {}", presets::ADDED_BY.join(", "))));
        }
        let level = level.unwrap_or(Level::Board);
        // Taken: every teammate the user has at any level, @main, and the names a huddle reserves.
        let mut taken: Vec<String> = layers::names(&self.teammates(slug));
        taken.extend(["you", "all", "system", "current"].iter().map(|s| s.to_string()));
        let name = gallery::free_name(e.get("name").and_then(Value::as_str).unwrap_or(""), &taken);
        let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let input = gallery::teammate_input(e, &name, ais, added_by, &now);
        let saved = self.save_preset_locked(slug, Some(&input), Some(&Value::from(level.name())), ais)?;
        let place = if level == Level::Global { "all boards" } else { "this board" };
        Ok(json!({ "teammate": saved, "scope": level.name(), "where": place }))
    }

    // ---- twins ----

    /// The twin of teammate `of` on AI `ai` (the same teammate on another AI, for a second opinion in a review): the
    /// saved one when there is one (a teammate with `twinOf` = `of` on that AI), else a new one made now: name
    /// `<of>-<ai>` (a number added when another teammate has that name), the same prompt, mode, workspace, lead,
    /// canEdit and level (board or all boards), that AI with its default model and the effort closest to `of`'s, no
    /// gallery link (a squad seat naming a gallery entry must never be filled by a twin). Answers the twin as lists show
    /// it and whether it was made now. Under the team's write lock, so two taps at once make one twin.
    pub fn twin(&self, slug: &str, of: &str, ai: &str) -> Result<(Obj, bool), Fail> {
        let ais = self.ais();
        let _w = WRITES.lock();
        self.twin_locked(slug, of, ai, &ais)
    }

    fn twin_locked(&self, slug: &str, of: &str, ai: &str, ais: &[AiInfo]) -> Result<(Obj, bool), Fail> {
        self.need_board(slug)?;
        let Some(ai) = choice::ai_id(ai) else {
            return Err(Fail::new(400, format!("provider must be one of {}", crate::provider::PROVIDER_IDS.join(", "))));
        };
        let of = preset_name(of);
        if of == presets::MAIN_PRESET {
            return Err(Fail::new(400, "@main is the host ticket's own session; it has no twin"));
        }
        let own = self.own_teammates(slug);
        let Some(orig) = own.iter().find(|p| p["name"] == of.as_str()) else {
            return Err(Fail::new(404, format!("no teammate \"{of}\": only a saved teammate can have a twin")));
        };
        if let Some(t) = orig.get("twinOf").and_then(Value::as_str) {
            return Err(Fail::new(400, format!("@{of} is a twin of @{t}; a twin has no twin of its own")));
        }
        let mut shown_orig = orig.clone();
        ai::resolve(&mut shown_orig, ais);
        if shown_orig.get("provider").and_then(Value::as_str) == Some(ai) {
            return Err(Fail::new(400, format!("@{of} already runs on {}; pick another AI for its twin", crate::provider::provider_name(ai))));
        }
        if let Some(t) = twin_in(&own, &of, ai) {
            return Ok((Self::shown(t.clone(), ais), false));
        }
        let mut taken: Vec<String> = layers::names(&self.teammates(slug));
        taken.extend(["you", "all", "system", "current"].iter().map(|s| s.to_string()));
        let name = gallery::free_name(&preset_name(&format!("{of}-{ai}")), &taken);
        let level = if orig.get("source").and_then(Value::as_str) == Some("global") { Level::Global } else { Level::Board };
        let offered = ais.iter().find(|a| a.id == ai).map(|i| i.efforts(None)).unwrap_or_default();
        let effort = choice::closest_effort(orig.get("effort").and_then(Value::as_str), &offered);
        let input = json!({
            "name": name,
            "prompt": orig.get("prompt").cloned().unwrap_or(Value::Null),
            "provider": ai,
            "model": null,
            "effort": effort,
            "providerPicked": true,
            "gallery": null,
            "mode": orig.get("mode").cloned().unwrap_or(Value::Null),
            "workspace": orig.get("workspace").cloned().unwrap_or(Value::Null),
            "lead": orig.get("lead").cloned().unwrap_or(Value::Bool(false)),
            "canEdit": orig.get("canEdit").cloned().unwrap_or(Value::Bool(false)),
            "twinOf": of,
        });
        let saved = self.save_preset_locked(slug, Some(&input), Some(&Value::from(level.name())), ais)?;
        Ok((saved, true))
    }

    /// The rename step for twins: every twin of `old` (`twinOf`) at the levels a rename reaches now names `new`; the
    /// twin keeps its own name. `levels`: (board slug or None for all boards) as the squads step walks them.
    fn rename_twin_links(&self, levels: &[Option<String>], old: &str, new: &str) -> Result<(), Fail> {
        for board in levels {
            let list = self.level_presets(board.as_deref());
            if !list.iter().any(|p| p.get("twinOf").and_then(Value::as_str) == Some(old)) {
                continue;
            }
            let next: Vec<Obj> = list
                .into_iter()
                .map(|mut p| {
                    if p.get("twinOf").and_then(Value::as_str) == Some(old) {
                        p.insert("twinOf".into(), Value::from(new));
                    }
                    p
                })
                .collect();
            self.write_list(&self.level_file(board.as_deref(), "huddle-presets.json"), &next)?;
        }
        Ok(())
    }

    // ---- squad seats ----

    /// The user's own teammates (global and this board's), without built-ins and @main: who fills squad seats.
    pub fn own_teammates(&self, slug: &str) -> Vec<Obj> {
        self.presets(slug)
            .into_iter()
            .filter(|p| p.get("source").and_then(Value::as_str) != Some("builtin") && p.get("name").and_then(Value::as_str) != Some(presets::MAIN_PRESET))
            .collect()
    }

    /// `GET /huddle-templates`: the squads, each seat with its `fill` (`seats::seat_view`: who fills it, "in place of",
    /// the teammates it could swap to).
    pub fn templates_view(&self, slug: &str) -> Vec<Obj> {
        let own = self.own_teammates(slug);
        self.templates(slug).iter().map(|t| seats::squad_view(&own, t)).collect()
    }

    /// Fills a roster's seats before a huddle starts: each seat that names a teammate runs as the user's teammate that
    /// fills it (`seats::fill`: a pin, the one made from the gallery entry edited last, or the one of that name), and a
    /// gallery entry the user has no teammate for is added from the gallery first (this board, the gallery's AI,
    /// `addedBy`). Seats without a name (a role and a prompt) stay one-off seats. A name with neither stays as it is
    /// (the roster check refuses it). Answers the roster with `preset` set to the filling teammate (`teammate` dropped)
    /// and the teammates added, as saved.
    /// `ais`: the board's AI states (`ais`), read by the caller before any lock it holds (the first read waits for each
    /// AI's probe); a gallery seat is added on them.
    pub fn fill_roster(&self, slug: &str, roster: &[Value], added_by: &str, ais: &[AiInfo]) -> Result<(Vec<Value>, Vec<Obj>), Fail> {
        let _w = WRITES.lock();
        self.need_board(slug)?;
        let mut own = self.own_teammates(slug);
        let mut added: Vec<Obj> = Vec::new();
        let mut out = Vec::with_capacity(roster.len());
        for e in roster {
            let Some(o) = e.as_object() else {
                out.push(e.clone());
                continue;
            };
            let mut o = o.clone();
            let pick = o.shift_remove("teammate");
            let Some(seat) = o.get("preset").and_then(Value::as_str).map(|p| p.trim().to_string()).filter(|p| !p.is_empty()) else {
                out.push(Value::Object(o));
                continue;
            };
            let name = match seats::fill(&own, &seat, pick.as_ref().and_then(Value::as_str).map(str::trim)) {
                seats::Fill::Teammate(n) => Some(n),
                seats::Fill::Gallery(g) => {
                    let r = self.add_from_gallery_locked(slug, &g, Some(Level::Board), Some(added_by), ais)?;
                    let t = r["teammate"].as_object().cloned().unwrap_or_default();
                    let n = t.get("name").and_then(Value::as_str).unwrap_or(&g).to_string();
                    added.push(t);
                    own = self.own_teammates(slug);
                    Some(n)
                }
                seats::Fill::Unknown => None,
            };
            if let Some(n) = name {
                o.insert("preset".into(), Value::from(n));
            }
            out.push(Value::Object(o));
        }
        Ok((out, added))
    }

    /// `POST /huddle-presets/:name/rename` `{ name, scope? }`: renames a teammate at its level (the one asked for,
    /// else the one in effect) and every squad seat that names it: a board teammate's squads on this board; an
    /// all-boards teammate's squads for all boards and on every board. The new name must be free (no teammate of it at
    /// any level here, not @main or a reserved handle). Answers `{ teammate, squads, schedules }` (`squads`: the squads changed,
    /// as `<scope>:<name>`; `schedules`: the schedules that ran as it, rewritten through the rename hook, as
    /// `<board>:<id>`).
    pub fn rename_preset(&self, slug: &str, old: &str, new_in: Option<&Value>, level: Option<&str>) -> Result<Value, Fail> {
        let _w = WRITES.lock();
        self.need_board(slug)?;
        let old = preset_name(old);
        let new = preset_name(jsv::str_of(new_in).unwrap_or(""));
        if new.is_empty() {
            return Err(Fail::new(400, "name is required: the new name (letters, digits and dashes)"));
        }
        if old == presets::MAIN_PRESET {
            return Err(Fail::new(400, "@main is the host ticket's own session; it can't be renamed"));
        }
        if let Some(e) = presets::ai_name_taken(&new) {
            return Err(Fail::new(400, e));
        }
        let source = self.own_teammates(slug).into_iter().find(|p| p["name"] == old.as_str()).and_then(|p| p.get("source").and_then(Value::as_str).map(String::from));
        let Some(source) = source else { return Err(Fail::new(404, format!("no teammate \"{old}\""))) };
        let lvl = Self::level_of(level, Some(source.as_str()))?;
        let at = (lvl == Level::Board).then_some(slug);
        let list = self.level_presets(at);
        if layers::find(&list, &old).is_none() {
            return Err(Fail::new(404, format!("no teammate \"{old}\" at this level")));
        }
        if new == old {
            let t = self.presets(slug).into_iter().find(|p| p["name"] == old.as_str()).unwrap_or_default();
            return Ok(json!({ "teammate": Self::shown(t, &self.ais()), "squads": [] }));
        }
        // Taken: the user's own teammates at any level (a gallery entry's name is free, as for a new teammate).
        let mut taken = layers::names(&self.own_teammates(slug));
        taken.extend(layers::names(&self.level_presets(None)));
        taken.extend(["you", "all", "system", "current", presets::MAIN_PRESET].iter().map(|s| s.to_string()));
        if taken.contains(&new) {
            return Err(Fail::new(409, format!("a teammate named \"{new}\" already exists; pick another name")));
        }
        let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let renamed: Vec<Obj> = list
            .into_iter()
            .map(|mut p| {
                if p["name"] == old.as_str() {
                    // An old changed built-in is linked to its gallery entry by its name only: keep the link.
                    // A twin has no such link (`gallery::made_from`).
                    if jsv::nullish(p.get("gallery")) && jsv::nullish(p.get("twinOf")) && gallery::entry(&old).is_some() {
                        p.insert("gallery".into(), Value::from(old.clone()));
                    }
                    p.insert("name".into(), Value::from(new.clone()));
                    p.insert("updatedAt".into(), Value::from(now.clone()));
                }
                p
            })
            .collect();
        self.write_list(&self.level_file(at, "huddle-presets.json"), &renamed)?;
        // The squads that can see it: this board's; for an all-boards teammate the all-boards ones and every board's.
        let mut levels: Vec<(String, Option<String>)> = vec![];
        if lvl == Level::Global {
            levels.push(("global".into(), None));
            let boards = self.dir.list_profiles().map(|ps| ps.iter().filter_map(|p| p.slug().map(str::to_string)).collect::<Vec<_>>()).unwrap_or_default();
            levels.extend(boards.into_iter().map(|b| (b.clone(), Some(b))));
        } else {
            levels.push((slug.to_string(), Some(slug.to_string())));
        }
        // Twins follow the teammate they copy (`twinOf`), at the same levels; a board with its own teammate of the
        // old name keeps its twins pointing at that one.
        let twin_levels: Vec<Option<String>> = levels
            .iter()
            .filter(|(_, b)| lvl != Level::Global || b.as_deref().is_none_or(|b| layers::find(&self.level_presets(Some(b)), &old).is_none()))
            .map(|(_, b)| b.clone())
            .collect();
        self.rename_twin_links(&twin_levels, &old, &new)?;
        let mut squads: Vec<Value> = Vec::new();
        // The boards whose schedules see it: the same boards as the squads (not one with its own teammate of the name).
        let mut boards: Vec<String> = Vec::new();
        for (label, board) in levels {
            // A board with its own teammate of the old name keeps its squads pointing at that one.
            if let Some(b) = board.as_deref()
                && lvl == Level::Global
                && layers::find(&self.level_presets(Some(b)), &old).is_some()
            {
                continue;
            }
            if let Some(b) = &board {
                boards.push(b.clone());
            }
            let file = self.level_file(board.as_deref(), "huddle-templates.json");
            let ts = self.level_templates(board.as_deref());
            let mut changed = false;
            let next: Vec<Obj> = ts
                .into_iter()
                .map(|mut t| {
                    let roster = t.get("roster").and_then(Value::as_array).cloned().unwrap_or_default();
                    if let Some(r) = seats::renamed(&roster, &old, &new) {
                        t.insert("roster".into(), Value::Array(r));
                        squads.push(Value::from(format!("{label}:{}", jsv::js_string(t.get("name")))));
                        changed = true;
                    }
                    t
                })
                .collect();
            if changed {
                self.write_list(&file, &next)?;
            }
        }
        let not_moved = self.move_role_notes(slug, lvl, &old, &new);
        let hook = self.rename_hook.read().clone();
        let schedules: Vec<String> = hook.map(|h| h(&old, &new, &boards)).unwrap_or_default();
        let t = self.presets(slug).into_iter().find(|p| p["name"] == new.as_str()).ok_or_else(|| Fail::new(500, "the renamed teammate is missing"))?;
        let mut t = Self::shown(t, &self.ais());
        t.insert("builtin".into(), Value::Bool(false));
        let mut out = json!({ "teammate": t, "squads": squads, "schedules": schedules });
        if !not_moved.is_empty() {
            // The teammate and its squads are saved already; the notes files listed stay under the old name, whole.
            eprintln!("[team] renaming {old} to {new}: notes files not moved: {}", not_moved.join("; "));
            out["notesNotMoved"] = json!(not_moved);
        }
        Ok(out)
    }

    /// A renamed teammate's notes go with it (helpers are told the notes of their teammate's name, `lessons_for`).
    /// An all-boards teammate: its all-boards notes and every board's, except a board with its own teammate of the old
    /// name (those are that teammate's, as its squads stay); while such a board teammate is left, the all-boards notes
    /// are copied, not moved, as it is still told them. A board teammate: this board's notes, and the all-boards ones
    /// under the old name only when no teammate of that name is left (none for all boards, none on another board): they
    /// were told to this teammate alone. Called after the teammate files are written, under `WRITES`. Goes on file by
    /// file; returns the files it couldn't move (each still whole under the old name).
    fn move_role_notes(&self, slug: &str, lvl: Level, old: &str, new: &str) -> Vec<String> {
        let boards = self.dir.list_profiles().map(|ps| ps.iter().filter_map(|p| p.slug().map(str::to_string)).collect::<Vec<_>>()).unwrap_or_default();
        let has_own = |b: &str| layers::find(&self.level_presets(Some(b)), old).is_some();
        // (move the all-boards file, keep a copy under the old name, boards whose file moves)
        let (general, keep_general, repo_boards): (bool, bool, Vec<String>) = if lvl == Level::Global {
            let (own, rest): (Vec<String>, Vec<String>) = boards.into_iter().partition(|b| has_own(b));
            (true, !own.is_empty(), rest)
        } else {
            let left = layers::find(&self.level_presets(None), old).is_some() || boards.iter().any(|b| b != slug && has_own(b));
            (!left, false, vec![slug.to_string()])
        };
        let mut not_moved = Vec::new();
        if general && let Err(e) = self.move_notes_file(slug, Scope::General, old, new, keep_general) {
            not_moved.push(format!("all boards' notes of {old}: {e}"));
        }
        for b in repo_boards {
            if let Err(e) = self.move_notes_file(&b, Scope::Repo, old, new, false) {
                not_moved.push(format!("board {b}'s notes of {old}: {e}"));
            }
        }
        not_moved
    }

    /// One scope's notes file from `old` to `new`, every line kept. No file under `new`: the file goes as it is (its
    /// header names the new teammate). A file there: its text stays and each line of the moved file it doesn't have
    /// yet is added after it (a note line is a duplicate when its note text matches; a line that isn't a note when it
    /// is the same line). The old file is removed only after the new one is written, and kept when `keep_old`. Never
    /// `_all` (not a teammate's name).
    fn move_notes_file(&self, slug: &str, scope: Scope, old: &str, new: &str, keep_old: bool) -> Result<(), String> {
        if old == notes::ALL_ROLES || new == notes::ALL_ROLES {
            return Ok(());
        }
        let from = self.notes_file(slug, old, scope);
        let text = match std::fs::read_to_string(&from) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.to_string()),
        };
        let to = self.notes_file(slug, new, scope);
        let old_head = notes::serialize_notes(old, scope, &[]);
        let old_head: Vec<&str> = old_head.lines().filter(|l| !l.is_empty()).collect();
        let out = match std::fs::read_to_string(&to) {
            Ok(mut target) => {
                let have: std::collections::HashSet<String> = target.lines().map(line_key).collect();
                for l in text.lines() {
                    if l.trim().is_empty() || old_head.contains(&l) {
                        continue;
                    }
                    if !have.contains(&line_key(l)) {
                        if !target.is_empty() && !target.ends_with('\n') {
                            target.push('\n');
                        }
                        target.push_str(l);
                        target.push('\n');
                    }
                }
                target
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let new_head = notes::serialize_notes(new, scope, &[]);
                match (text.split_once('\n'), new_head.lines().next()) {
                    (Some((first, rest)), Some(h)) if Some(&first) == old_head.first() => format!("{h}\n{rest}"),
                    _ => text,
                }
            }
            Err(e) => return Err(e.to_string()),
        };
        write_text(&to, out.as_bytes(), Replace::Atomic, false).map_err(|e| e.to_string())?;
        if keep_old {
            return Ok(());
        }
        // The lines are under the new name now: a failed remove leaves them in both, never in neither.
        std::fs::remove_file(&from).map_err(|e| format!("written under {new}, old file left: {e}"))
    }

    /// `levelOf`: the level a delete goes to: the one asked for, else the one in effect.
    fn level_of(asked: Option<&str>, source: Option<&str>) -> Result<Level, Fail> {
        match asked {
            Some(a) if !a.is_empty() => Level::of(Some(&Value::from(a))).ok_or_else(|| Fail::new(400, "scope must be board or global")),
            _ => Ok(if source == Some("global") { Level::Global } else { Level::Board }),
        }
    }

    /// Bun's status for a failed delete: 409 when the message names a built-in, else 404.
    fn delete_fail(e: String) -> Fail {
        Fail::new(if e.contains("built-in") { 409 } else { 404 }, e)
    }

    /// `Huddles.deletePreset`: `{ reset, presets }`.
    pub fn delete_preset(&self, slug: &str, name: &str, level: Option<&str>) -> Result<Value, Fail> {
        let _w = WRITES.lock();
        let n = preset_name(name);
        let source = self.presets(slug).into_iter().find(|p| p["name"] == n.as_str()).and_then(|p| p.get("source").and_then(Value::as_str).map(String::from));
        let lvl = Self::level_of(level, source.as_deref())?;
        let global = self.level_presets(None);
        let at = (lvl == Level::Board).then_some(slug);
        // Built-ins are gallery entries, not teammates: `reset` says only whether the user's own one for all boards
        // shows again.
        let (list, reset) = presets::delete_preset(&self.level_presets(at), name, &layers::lower_levels(&[], &global, lvl)).map_err(Self::delete_fail)?;
        self.write_list(&self.level_file(at, "huddle-presets.json"), &list)?;
        Ok(json!({ "reset": reset, "presets": self.teammates(slug) }))
    }

    // ---- squads (templates) ----

    pub fn level_templates(&self, slug: Option<&str>) -> Vec<Obj> {
        self.read_list(&self.level_file(slug, "huddle-templates.json"), templates::clean_templates)
    }

    /// `Huddles.templates`.
    pub fn templates(&self, slug: &str) -> Vec<Obj> {
        templates::merge_templates(&self.level_templates(None), &self.level_templates(Some(slug)))
    }

    /// `Huddles.saveTemplate`.
    pub fn save_template(&self, slug: &str, input: Option<&Value>, level: Option<&Value>) -> Result<Obj, Fail> {
        let _w = WRITES.lock();
        self.save_template_locked(slug, input, level)
    }

    fn save_template_locked(&self, slug: &str, input: Option<&Value>, level: Option<&Value>) -> Result<Obj, Fail> {
        self.need_board(slug)?;
        let level = Level::of(level).ok_or_else(|| Fail::new(400, "scope must be board or global"))?;
        let global = self.level_templates(None);
        let board = self.level_templates(Some(slug));
        let names = self.preset_names(slug);
        let lower = layers::lower_levels(templates::builtins(), &global, level);
        let (list, t) = templates::save_template(if level == Level::Global { &global } else { &board }, input, Some(&names), &lower)
            .map_err(|e| Fail::new(400, e))?;
        let name = t["name"].as_str().unwrap_or("").to_string();
        self.write_list(&self.level_file((level == Level::Board).then_some(slug), "huddle-templates.json"), &list)?;
        if level == Level::Global && layers::find(&board, &name).is_some() {
            let rest: Vec<Obj> = board.into_iter().filter(|x| x["name"] != name.as_str()).collect();
            self.write_list(&self.level_file(Some(slug), "huddle-templates.json"), &rest)?;
        }
        self.templates(slug).into_iter().find(|x| x["name"] == name.as_str()).ok_or_else(|| Fail::new(500, "the saved squad is missing"))
    }

    /// `Huddles.deleteTemplate`: `{ reset, templates }`.
    pub fn delete_template(&self, slug: &str, name: &str, level: Option<&str>) -> Result<Value, Fail> {
        let _w = WRITES.lock();
        let n = preset_name(name);
        let source = self.templates(slug).into_iter().find(|t| t["name"] == n.as_str()).and_then(|t| t.get("source").and_then(Value::as_str).map(String::from));
        let lvl = Self::level_of(level, source.as_deref())?;
        let global = self.level_templates(None);
        let at = (lvl == Level::Board).then_some(slug);
        let (list, reset) = templates::delete_template(&self.level_templates(at), name, &layers::lower_levels(templates::builtins(), &global, lvl))
            .map_err(Self::delete_fail)?;
        self.write_list(&self.level_file(at, "huddle-templates.json"), &list)?;
        Ok(json!({ "reset": reset, "templates": self.templates(slug) }))
    }

    /// `store.getTicket(slug, id)` found it: through R2a once it is in, else the ticket's file is there.
    pub fn ticket_exists(&self, slug: &str, id: &str) -> bool {
        if let Some(t) = self.tickets.read().clone() {
            return t.exists(slug, id);
        }
        safe_part(slug) && safe_part(id) && self.dir.ticket_file(slug, id).is_file()
    }

    /// `Huddles.saveSquad` plus the squad card of `POST /squads`: first each person with no preset as a teammate at
    /// the same level, then the squad. Everything is checked before anything is written. `learning`: a huddle's
    /// proposed squad this saves; `card`: a ticket's squad card to mark saved. Answers `{ squad, teammates }`.
    pub fn save_squad(
        &self,
        slug: &str,
        input: Option<&Value>,
        level: Option<&Value>,
        learning: Option<LearningCard>,
        replace: bool,
        card: Option<TicketCard>,
    ) -> Result<Value, Fail> {
        let _w = WRITES.lock();
        self.need_board(slug)?;
        let level = Level::of(level).ok_or_else(|| Fail::new(400, "scope must be board or global"))?;
        let learnings = self.learnings.read().clone();
        let tickets = self.tickets.read().clone();
        if let Some((hid, lid)) = learning {
            match &learnings {
                Some(l) => l.check(slug, hid, lid)?,
                None => return Err(Fail::new(503, format!("saving a huddle's proposed squad is {NOT_YET}"))),
            }
        }
        // A card never replaces a squad by surprise: the user renames it, or confirms (replace).
        let name = presets::input_name(input);
        if let Some(existing) = self.templates(slug).into_iter().find(|t| t["name"] == name.as_str())
            && !replace
        {
            return Err(Fail::new(
                409,
                format!(
                    "a squad named \"{name}\" already exists ({}); rename this one, or save with replace to change that one",
                    jsv::js_string(existing.get("label"))
                ),
            ));
        }
        // A squad for all boards may only point at teammates every board has (built-in and global); a new one never
        // takes a name this board has.
        let reach = if level == Level::Global {
            layers::names(&layers::lower_levels(presets::builtins(), &self.level_presets(None), Level::Board))
        } else {
            self.preset_names(slug)
        };
        let taken = self.preset_names(slug);
        let plan = squad::squad_save_plan(input, &reach, Some(&taken)).map_err(|e| Fail::new(400, e))?;
        if card.is_some() && tickets.is_none() {
            return Err(Fail::new(503, format!("saving a squad card on a ticket is {NOT_YET}")));
        }
        let scope = Value::from(level.name());
        let ais = self.ais();
        for p in &plan.create {
            self.save_preset_locked(slug, Some(&Value::Object(p.clone())), Some(&scope), &ais)?;
        }
        let saved = self.save_template_locked(slug, Some(&Value::Object(plan.squad.clone())), Some(&scope))?;
        let created: Vec<Value> = plan.create.iter().map(|p| p["name"].clone()).collect();
        let teammates = json!({ "created": created, "reused": plan.reused });
        let squad_name = saved["name"].as_str().unwrap_or("").to_string();
        if let (Some((hid, lid)), Some(l)) = (learning, &learnings) {
            let scope = if level == Level::Global { "general" } else { "repo" };
            l.mark_saved(slug, hid, lid, &squad_name, scope).map_err(|e| Fail::new(500, e))?;
        }
        if let (Some((id, uuid)), Some(t)) = (card, &tickets) {
            let state = json!({
                "state": "saved", "name": squad_name, "scope": level.name(), "teammates": teammates,
                "at": ckanban_core::time::iso(ckanban_core::time::now_ms()),
            });
            t.mark_saved(slug, id, uuid, state).map_err(|e| Fail::new(500, e))?;
        }
        Ok(json!({ "squad": saved, "teammates": teammates }))
    }

    // ---- role notes ----

    fn notes_dir(&self, slug: &str, scope: Scope) -> PathBuf {
        match scope {
            Scope::General => self.dir.root.join("huddle-notes"),
            Scope::Repo => self.dir.profile_dir(slug).join("huddle-notes"),
        }
    }

    fn notes_file(&self, slug: &str, role: &str, scope: Scope) -> PathBuf {
        let level = if scope == Scope::General { FileLevel::Global } else { FileLevel::Board(slug) };
        self.dir.huddle_notes(level, role)
    }

    /// `Store.readHuddleNotes`: a role's notes, newest first.
    pub fn read_notes(&self, slug: &str, role: &str, scope: Scope) -> Vec<Note> {
        std::fs::read_to_string(self.notes_file(slug, role, scope)).map(|t| notes::parse_notes(&t)).unwrap_or_default()
    }

    /// `Store.noteFileRoles`: roles with a notes file in one scope.
    fn note_file_roles(&self, slug: &str, scope: Scope) -> Vec<String> {
        let Ok(rd) = std::fs::read_dir(self.notes_dir(slug, scope)) else { return Vec::new() };
        let mut out: Vec<String> = rd
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter_map(|f| f.strip_suffix(".md").map(String::from))
            .collect();
        out.sort();
        out
    }

    /// `Huddles.notes`: every role's notes that exist on disk, general and this board's repo notes, by role.
    pub fn notes(&self, slug: &str) -> Result<Value, Fail> {
        self.need_board(slug)?;
        let mut roles = self.note_file_roles(slug, Scope::General);
        roles.extend(self.note_file_roles(slug, Scope::Repo));
        roles.sort();
        roles.dedup();
        let mut out = Obj::new();
        for role in roles {
            if notes::note_role(Some(&Value::from(role.as_str()))).as_deref() != Some(role.as_str()) {
                continue;
            }
            let r = RoleNotes { general: self.read_notes(slug, &role, Scope::General), repo: self.read_notes(slug, &role, Scope::Repo) };
            out.insert(role, serde_json::to_value(r).unwrap_or(Value::Null));
        }
        Ok(Value::Object(out))
    }

    /// `Huddles.setNotes`: replace a role's notes in one scope (the user added, edited or deleted lines).
    pub fn set_notes(&self, slug: &str, role: &str, scope: &str, notes_in: Option<&Value>) -> Result<Vec<Note>, Fail> {
        let _w = WRITES.lock();
        self.need_board(slug)?;
        let r = notes::note_role(Some(&Value::from(role))).ok_or_else(|| Fail::new(400, format!("\"{role}\" is not a role name")))?;
        let scope = Scope::of(scope).ok_or_else(|| Fail::new(400, "scope must be general or repo"))?;
        let ns = notes::clean_notes(notes_in).map_err(|e| Fail::new(400, e))?;
        let text = notes::serialize_notes(&r, scope, &ns);
        write_text(&self.notes_file(slug, &r, scope), text.as_bytes(), Replace::Atomic, false).map_err(|e| Fail::new(500, e.to_string()))?;
        Ok(self.read_notes(slug, &r, scope))
    }
}

/// The twin of `of` on `ai` among `teammates`: the one with `twinOf` = `of` whose saved AI is `ai`.
pub fn twin_in<'a>(teammates: &'a [Obj], of: &str, ai: &str) -> Option<&'a Obj> {
    teammates.iter().find(|t| t.get("twinOf").and_then(Value::as_str) == Some(of) && t.get("provider").and_then(Value::as_str) == Some(ai))
}

/// What makes a notes file's line a duplicate: a note's text as `note_text` writes it, else the line itself.
fn line_key(line: &str) -> String {
    match notes::parse_notes(line).into_iter().next() {
        Some(n) => format!("note:{}", notes::note_text(&n.text)),
        None => format!("line:{}", line.trim()),
    }
}
