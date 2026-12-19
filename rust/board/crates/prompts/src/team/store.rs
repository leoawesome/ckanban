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
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};

use super::ai::{self, AiSource};
use super::gallery;
use super::jsv::{self, Obj};
use super::layers::{self, Level};
use super::memory;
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

/// A name that is an AI's own teammate's.
fn own_name(name: &str, ai: &str) -> Fail {
    Fail::new(409, format!("@{name} is {}'s own teammate; pick another name", crate::provider::provider_name(ai)))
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
pub(super) static WRITES: Mutex<()> = Mutex::new(());

/// Called after a teammate is renamed: (old name, new name, the boards whose schedules may name it). Answers what it
/// changed ("<board>:<schedule id>"). The schedules crate sits above this one, so it hooks in here.
pub type RenameHook = Arc<dyn Fn(&str, &str, &[String]) -> Vec<String> + Send + Sync>;

pub struct Team {
    pub(super) dir: DataDir,
    /// Each board's teammates as last read (`Team::who`).
    pub(super) kept_who: super::ai_rows::KeptWho,
    /// Held to read while something is saved that names a teammate (a schedule, a new ticket, carry on), and to write
    /// while a deletion checks one last time and takes the name away (`naming`).
    naming: RwLock<()>,
    pub(super) ai_hooks: RwLock<super::ai_rows::Hooks>,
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
        Team { naming: RwLock::new(()), dir: DataDir::new(root.to_path_buf()), kept_who: Default::default(), ai_hooks: Default::default(), rename_hook: RwLock::new(None), tickets: RwLock::new(None), learnings: RwLock::new(None), ais: RwLock::new(None) }
    }

    /// Held while something that names a teammate is checked and saved, so a deletion can't take the name away in
    /// between. Never take it twice on one thread.
    pub fn naming(&self) -> parking_lot::RwLockReadGuard<'_, ()> {
        self.naming.read()
    }

    /// Held by a deletion from its last check until the name is gone.
    pub fn naming_closed(&self) -> parking_lot::RwLockWriteGuard<'_, ()> {
        self.naming.write()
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

    /// Whether a teammate on `ai` (and Claude account `account`) can work now (`AiSource::work`).
    pub fn work(&self, ai: &str, account: Option<&str>) -> ai::Work {
        let src = self.ais.read().clone();
        match src {
            Some(s) => s.work(ai, account),
            None => ai::Work::of(choice::offline_ais().iter().find(|a| a.id == ai), ai),
        }
    }

    /// The board's settings (`profile.json`), for `huddleProvider`.
    pub(super) fn profile_map(&self, slug: &str) -> Option<serde_json::Map<String, Value>> {
        self.dir.profile(slug).map(|p| p.record.0)
    }

    /// `store.getProfile(slug)` exists.
    pub fn has_board(&self, slug: &str) -> bool {
        safe_part(slug) && self.dir.profile(slug).is_some()
    }

    fn need_board(&self, slug: &str) -> Result<(), Fail> {
        if self.has_board(slug) { Ok(()) } else { Err(Fail::new(404, format!("board {slug} not found"))) }
    }

    pub(super) fn level_file(&self, slug: Option<&str>, name: &str) -> PathBuf {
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

    pub(super) fn write_list(&self, file: &Path, list: &[Obj]) -> Result<(), Fail> {
        let v = Value::Array(list.iter().cloned().map(Value::Object).collect());
        write_json(file, &v, formats::HUDDLE_PRESETS).map_err(|e| Fail::new(500, e.to_string()))?;
        if file.file_name().is_some_and(|n| n == "huddle-presets.json") {
            self.keep_rows(file, v.as_array().map(Vec::as_slice).unwrap_or_default());
        }
        Ok(())
    }

    // ---- teammates ----

    /// `Store.listHuddlePresets`: one level's (a board's, or the global ones with None).
    pub fn level_presets(&self, slug: Option<&str>) -> Vec<Obj> {
        self.read_list(&self.level_file(slug, "huddle-presets.json"), presets::clean_presets)
    }

    /// Looks are shared by handle. Preserve a look if any remaining board
    /// uses the name, or if we cannot reliably check its settings.
    pub fn still_uses_handle(&self, name: &str) -> bool {
        let used = |scope: Option<&str>| super::ai_rows::read_list_strict(&self.level_file(scope, "huddle-presets.json"))
            .map(|rows| rows.iter().any(|r| presets::input_name(Some(r)) == name)).unwrap_or(true);
        used(None) || self.dir.list_profiles().map(|profiles| profiles.iter().any(|p| used(p.slug()))).unwrap_or(true)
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
        self.save_preset_as(slug, input, level, false)
    }

    /// `save_preset` for a new teammate (the Team screen's form, a proposed one): it never takes the place of an AI's
    /// own, nor becomes one by its name, as the lists those work from leave them out. Saving over any other teammate of
    /// that name is as before.
    pub fn save_new_preset(&self, slug: &str, input: Option<&Value>, level: Option<&Value>) -> Result<Obj, Fail> {
        self.save_preset_as(slug, input, level, true)
    }

    /// Chat creation never edits, promotes or shadows a saved teammate. Keep the
    /// original rows (including fields from other versions) when appending.
    pub fn create_teammate(&self, slug: &str, input: &Value) -> Result<(bool, Obj), Fail> {
        self.need_board(slug)?;
        let fields = ["name", "prompt", "provider", "model", "effort", "account", "mode", "lead", "canEdit", "workspace", "does", "label", "gallery"];
        let given = input.as_object().ok_or_else(|| Fail::new(400, "Expected a teammate."))?;
        let level = Level::of(Some(&input.get("scope").cloned().unwrap_or(json!("board")))).ok_or_else(|| Fail::new(400, "scope must be board or global"))?;
        if let Some(key) = given.keys().find(|k| k.as_str() != "scope" && !fields.contains(&k.as_str())) {
            return Err(Fail::new(400, format!("Unsupported teammate field {key}.")));
        }
        let name = presets::input_name(Some(input));
        if presets::is_reserved(&name) || presets::is_builtin(&name) || crate::provider::choice::ai_id(&name).is_some() {
            return Err(Fail::new(409, format!("@{name} is reserved or built in. Choose another name.")));
        }
        let ais = self.ais();
        let (_, mut new) = presets::save_preset(&[], Some(input), &[], &ais, &Accounts::load(&self.dir.root)).map_err(|e| Fail::new(400, e))?;
        for key in fields.into_iter().filter(|k| *k != "name") {
            if let Some(value) = given.get(key).filter(|v| !v.is_null()) {
                let requested = value.as_str().map(|s| Value::from(s.trim())).unwrap_or_else(|| value.clone());
                if key == "label" && requested == name || key == "does" {
                    continue; // The normal parser omits redundant labels and folds whitespace in descriptions.
                }
                if requested != "" && new.get(key) != Some(&requested) {
                    return Err(Fail::new(400, format!("Cannot keep the requested {key} with these settings.")));
                }
            }
        }
        {
            let _w = WRITES.lock();
            for scope in [Some(slug), None] {
                let file = self.level_file(scope, "huddle-presets.json");
                let rows = super::ai_rows::read_list_strict(&file).map_err(|e| Fail::new(500, e))?;
                for row in rows.iter().filter(|r| presets::input_name(Some(r)) == name) {
                    let row = row.as_object().ok_or_else(|| Fail::new(500, "Cannot read the team."))?;
                    if level == Level::Global && scope.is_some() {
                        return Err(Fail::new(409, format!("@{name} already exists on this board. Use an explicit edit to change scope.")));
                    }
                    if presets::ai_of(row).is_none() && fields.iter().all(|k| row.get(*k).filter(|v| !v.is_null()) == new.get(*k).filter(|v| !v.is_null())) {
                        let mut saved = row.clone();
                        saved.insert("source".into(), json!(if scope.is_some() { "board" } else { "global" }));
                        return Ok((false, saved));
                    }
                    return Err(Fail::new(409, format!("@{name} already exists with different settings. Nothing changed. Ask which name to use.")));
                }
            }
            new.insert("updatedAt".into(), Value::from(ckanban_core::time::iso(ckanban_core::time::now_ms())));
            self.add_rows((level == Level::Board).then_some(slug), vec![new.clone()])?;
        }
        new.insert("source".into(), json!(level.name()));
        self.teammate_changed(slug, level, None);
        Ok((true, new))
    }

    /// Saving a lesson as a new role must not overwrite a teammate created
    /// between the huddle's lookup and the write.
    pub fn create_lesson_role(&self, slug: &str, input: &Value) -> Result<(), Fail> {
        let ais = self.ais();
        let name = presets::input_name(Some(input));
        {
            let _w = WRITES.lock();
            if layers::find(&self.presets(slug), &name).is_some() {
                return Err(Fail::new(409, format!("a role \"{name}\" already exists; save the lesson to it instead")));
            }
            self.save_checked(slug, Some(input), None, &ais, true)?;
        }
        self.teammate_changed(slug, Level::Board, None);
        Ok(())
    }

    pub fn edit_teammate(&self, slug: &str, input: &Value) -> Result<Obj, Fail> {
        let ais = self.ais();
        let name = presets::input_name(Some(input));
        let (saved, level, was) = {
            let _w = WRITES.lock();
            for scope in [Some(slug), None] {
                super::ai_rows::read_list_strict(&self.level_file(scope, "huddle-presets.json")).map_err(|e| Fail::new(500, e))?;
            }
            let was = presets::ai_label(&self.who(slug).rows, &name);
            let current = self.own_teammates(slug).into_iter().find(|r| r["name"] == name)
                .ok_or_else(|| Fail::new(404, format!("No saved teammate @{name}")))?;
            let level = input.get("scope").or_else(|| current.get("source"));
            let saved = self.save_checked(slug, Some(input), level, &ais, false)?;
            (saved, Level::of(level).unwrap_or(Level::Board), was)
        };
        let cleared = || was.as_ref().filter(|(ai, _)| presets::ai_of(&saved) == Some(*ai)).map(|(ai, _)| (*ai, String::new()));
        let label = presets::ai_label(std::slice::from_ref(&saved), &name).or_else(cleared).filter(|l| Some(l) != was.as_ref());
        self.teammate_changed(slug, level, label);
        Ok(saved)
    }

    /// Optimistic concurrency token, not an authorization credential. Include both saved
    /// layers (including timestamps and legacy rows without one), before AI resolution.
    pub(super) fn edit_target(slug: &str, row: &Obj, global: &[Obj]) -> String {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut h = DefaultHasher::new();
        slug.hash(&mut h);
        let name = row["name"].as_str().unwrap_or("");
        json!([row, layers::find(global, name)]).to_string().hash(&mut h);
        format!("{:016x}", h.finish())
    }

    // Caller holds naming and WRITES from the comparison through the mutation.
    fn check_edit(&self, slug: &str, name: &str, expected: Option<&Value>) -> Result<Obj, Fail> {
        self.need_board(slug)?;
        let read = |scope| {
            let rows = super::ai_rows::read_list_strict(&self.level_file(scope, "huddle-presets.json")).map_err(|e| Fail::new(500, e))?;
            Ok::<_, Fail>(presets::clean_presets(Some(&Value::Array(rows))))
        };
        let global = read(None)?;
        let board = read(Some(slug))?;
        Self::own_from(presets::merge_presets(&global, &board)).into_iter()
            .find(|p| p["name"] == name && expected.and_then(Value::as_str) == Some(Self::edit_target(slug, p, &global).as_str()))
            .ok_or_else(|| Fail::new(409, "This teammate changed. Copy your changes and reopen Edit."))
    }

    /// The face writer takes AVATAR_WRITES last. No network or async work in the callback.
    pub fn with_edit_target<T>(&self, slug: &str, name: &str, expected: Option<&Value>, write: impl FnOnce() -> T) -> Result<T, Fail> {
        let _n = self.naming();
        let _w = WRITES.lock();
        self.check_edit(slug, name, expected)?;
        Ok(write())
    }

    fn save_preset_as(&self, slug: &str, input: Option<&Value>, level: Option<&Value>, new: bool) -> Result<Obj, Fail> {
        // The AIs first: the first read waits for their probe, which must not hold up every other team write.
        let ais = self.ais();
        let name = presets::input_name(input);
        let was = presets::ai_label(&self.who(slug).rows, &name);
        // Older daemons reject these scope values instead of silently ignoring a precondition.
        let checked = level.and_then(Value::as_str).and_then(|s| s.strip_prefix("checked-")).filter(|_| !new);
        let effective = checked.map(|s| Value::from(if s == "global" { "global" } else { "board" }));
        let edit = level.and_then(Value::as_str).and_then(|s| s.strip_prefix("edit-")).filter(|_| !new).map(Value::from);
        let level = edit.as_ref().or(effective.as_ref()).or(level);
        let saved = {
            // A deletion holds naming_closed from its final target check through removing the rows.
            let _n = self.naming();
            let _w = WRITES.lock();
            if edit.is_some() {
                self.check_edit(slug, &name, input.and_then(|v| v.get("editTarget")))?;
            }
            if let Some(expected) = checked {
                let row = self.own_teammates(slug).into_iter().find(|p| p["name"] == name);
                if !row.is_some_and(|p| super::removal::layer(&p) == expected
                    && input.and_then(|v| v.get("expectedVersion")) == Some(p.get("updatedAt").unwrap_or(&Value::Null))) {
                    return Err(Fail::new(409, "This teammate changed. Reopen Runs on.".to_string()));
                }
            }
            if new {
                self.not_an_ai_s_own(slug, &name)?;
            }
            self.save_checked(slug, input, level, &ais, new)?
        };
        // Cleared: the older screens' name goes too ("").
        let cleared = || was.as_ref().filter(|(ai, _)| presets::ai_of(&saved) == Some(*ai)).map(|(ai, _)| (*ai, String::new()));
        let label = presets::ai_label(std::slice::from_ref(&saved), &name).or_else(cleared).filter(|l| Some(l) != was.as_ref());
        self.teammate_changed(slug, Level::of(level).unwrap_or(Level::Board), label);
        Ok(saved)
    }

    fn not_an_ai_s_own(&self, slug: &str, name: &str) -> Result<(), Fail> {
        let rows = self.level_presets(None).into_iter().chain(self.level_presets(Some(slug)));
        match rows.filter(|r| r.get("name").and_then(Value::as_str) == Some(name)).find_map(|r| presets::ai_of(&r)) {
            Some(ai) => Err(own_name(name, ai)),
            None => Ok(()),
        }
    }

    fn save_preset_locked(&self, slug: &str, input: Option<&Value>, level: Option<&Value>, ais: &[AiInfo]) -> Result<Obj, Fail> {
        self.save_checked(slug, input, level, ais, false)
    }

    /// `new`: refused when the teammate would become an AI's own by its name.
    fn save_checked(&self, slug: &str, input: Option<&Value>, level: Option<&Value>, ais: &[AiInfo], new: bool) -> Result<Obj, Fail> {
        self.need_board(slug)?;
        let level = Level::of(level).ok_or_else(|| Fail::new(400, "scope must be board or global"))?;
        let global = self.level_presets(None);
        let board = self.level_presets(Some(slug));
        let lower = layers::lower_levels(presets::builtins(), &global, level);
        // For all boards from now on: it stays as this board has it (its AI, model, account...), and keeps every old name.
        let start = match layers::find(&board, &presets::input_name(input)).filter(|_| level == Level::Global) {
            Some(own) => {
                let mut own = own.clone();
                if let Some(g) = layers::find(&global, &presets::input_name(input)) {
                    presets::add_renamed(&mut own, g);
                }
                layers::with_item(&global, own)
            }
            None => global,
        };
        let (mut list, preset) =
            presets::save_preset(if level == Level::Global { &start } else { &board }, input, &lower, ais, &Accounts::load(&self.dir.root)).map_err(|e| Fail::new(400, e))?;
        let name = preset["name"].as_str().unwrap_or("").to_string();
        if let Some(ai) = presets::would_become(&preset, None).filter(|_| new) {
            return Err(own_name(&name, ai));
        }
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

    // ---- squad seats ----

    /// The user's own teammates (global and this board's), without built-ins and @main: who fills squad seats.
    pub fn own_teammates(&self, slug: &str) -> Vec<Obj> {
        Self::own_from(self.presets(slug))
    }

    fn own_from(presets: Vec<Obj>) -> Vec<Obj> {
        presets.into_iter()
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
    /// Stage gallery changes in memory. Validate against the exact presets returned for expansion before
    /// writing anything, so a concurrent edit cannot change the model between validation and joining.
    pub fn fill_roster(
        &self, slug: &str, roster: &[Value], added_by: &str, ais: &[AiInfo],
        validate: impl FnOnce(&[Value], &[Obj]) -> Result<(), Fail>,
    ) -> Result<(Vec<Value>, Vec<Obj>, Vec<Obj>), Fail> {
        let _w = WRITES.lock();
        self.need_board(slug)?;
        if !presets::ADDED_BY.contains(&added_by) {
            return Err(Fail::new(400, format!("addedBy must be one of {}", presets::ADDED_BY.join(", "))));
        }
        let global = self.level_presets(None);
        let mut board = self.level_presets(Some(slug));
        let mut own = Self::own_from(presets::merge_presets(&global, &board));
        let mut added = Vec::new();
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
                    let entry = gallery::entry(&g).ok_or_else(|| Fail::new(404, format!("the gallery has no teammate {g}")))?;
                    let mut taken = layers::names(&own);
                    taken.extend(["main", "you", "all", "system", "current"].map(String::from));
                    let name = gallery::free_name(&g, &taken);
                    let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
                    let input = gallery::teammate_input(entry, &name, ais, Some(added_by), &now);
                    let lower = layers::lower_levels(presets::builtins(), &global, Level::Board);
                    let (list, preset) = presets::save_preset(&board, Some(&input), &lower, ais, &Accounts::load(&self.dir.root))
                        .map_err(|e| Fail::new(400, e))?;
                    board = list;
                    if let Some(p) = board.iter_mut().find(|p| p["name"] == name) {
                        p.insert("updatedAt".into(), now.into());
                    }
                    own.push(preset.clone());
                    added.push(Self::shown(preset, ais));
                    Some(name)
                }
                seats::Fill::Unknown => None,
            };
            if let Some(n) = name {
                o.insert("preset".into(), Value::from(n));
            }
            out.push(Value::Object(o));
        }
        let snapshot = presets::merge_presets(&global, &board);
        validate(&out, &snapshot)?;
        if !added.is_empty() {
            self.write_list(&self.level_file(Some(slug), "huddle-presets.json"), &board)?;
        }
        Ok((out, added, snapshot))
    }

    /// `POST /huddle-presets/:name/rename` `{ name, scope? }`: renames a teammate at its level (the one asked for,
    /// else the one in effect) and every squad seat that names it: a board teammate's squads on this board; an
    /// all-boards teammate's squads for all boards and on every board. The new name must be free (no teammate of it at
    /// any level here, not @main or a reserved handle). Answers `{ teammate, squads, schedules }` (`squads`: the squads changed,
    /// as `<scope>:<name>`; `schedules`: the schedules that ran as it, rewritten through the rename hook, as
    /// `<board>:<id>`).
    pub fn rename_preset(&self, slug: &str, old: &str, new_in: Option<&Value>, level: Option<&str>) -> Result<Value, Fail> {
        self.rename_with_target(slug, old, new_in, level, None)
    }

    pub(super) fn rename_with_target(&self, slug: &str, old: &str, new_in: Option<&Value>, level: Option<&str>, expected: Option<&Value>) -> Result<Value, Fail> {
        let _n = self.naming_closed();
        let _w = WRITES.lock();
        self.need_board(slug)?;
        let old = preset_name(old);
        let new = preset_name(jsv::str_of(new_in).unwrap_or(""));
        if new.is_empty() {
            return Err(Fail::new(400, "name is required: the new name (letters, digits and dashes)"));
        }
        if old == presets::MAIN_PRESET {
            return Err(Fail::new(400, "@main is the ticket's own session; it can't be renamed"));
        }
        let source = self.own_teammates(slug).into_iter().find(|p| p["name"] == old.as_str()).and_then(|p| p.get("source").and_then(Value::as_str).map(String::from));
        let Some(source) = source else { return Err(Fail::new(404, format!("no teammate \"{old}\""))) };
        let editing = level == Some("edit");
        let lvl = if editing {
            self.check_edit(slug, &old, expected)?;
            Self::level_of(None, Some(source.as_str()))?
        } else {
            Self::level_of(level, Some(source.as_str()))?
        };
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
        // This board's own version of an AI's teammate takes the name of the one for all boards (again): it is hidden here
        // by it anyway (`merge_presets`).
        let back = lvl == Level::Board && layers::find(&self.level_presets(None), &new).and_then(presets::ai_of).is_some_and(|a| layers::find(&list, &old).and_then(presets::ai_of) == Some(a));
        taken.extend(["you", "all", "system", "current", presets::MAIN_PRESET].iter().map(|s| s.to_string()));
        if taken.contains(&new) && !back {
            return Err(Fail::new(409, format!("a teammate named \"{new}\" already exists; pick another name")));
        }
        if let Some(row) = layers::find(&list, &old) {
            let mut next = Self::shown(row.clone(), &self.ais());
            next.insert("name".into(), Value::from(new.clone()));
            if let Some(ai) = presets::would_become(&next, Some(row)) {
                return Err(own_name(&new, ai));
            }
        }
        let now = ckanban_core::time::iso(ckanban_core::time::now_ms());
        let renamed: Vec<Obj> = list
            .into_iter()
            .map(|mut p| {
                if p["name"] == old.as_str() {
                    // An old changed built-in is linked to its gallery entry by its name only: keep the link.
                    if jsv::nullish(p.get("gallery")) && presets::ai_of(&p).is_none() && gallery::entry(&old).is_some() {
                        p.insert("gallery".into(), Value::from(old.clone()));
                    }
                    p.insert("name".into(), Value::from(new.clone()));
                    p.insert("updatedAt".into(), Value::from(now.clone()));
                    // Its tickets keep the old name and find it by this (`Who::at_desk`): there may be thousands.
                    presets::note_rename(&mut p, &old, &new, &now);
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
        self.rename_picks(slug, lvl, &old, &new)?;
        let not_moved = self.rename_memory(slug, lvl, &old, &new);
        // Capture the receipt before releasing WRITES, never by looking up a possibly
        // replaced teammate in a later request.
        let target = editing.then(|| self.own_teammates(slug).into_iter().find(|p| p["name"] == new)
            .map(|p| Self::edit_target(slug, &p, &self.level_presets(None)))).flatten();
        // Delete takes the schedule lock before WRITES. Never enter the
        // schedule hook with WRITES held.
        drop(_w);
        let hook = self.rename_hook.read().clone();
        let schedules: Vec<String> = hook.map(|h| h(&old, &new, &boards)).unwrap_or_default();
        let t = self.presets(slug).into_iter().find(|p| p["name"] == new.as_str()).ok_or_else(|| Fail::new(500, "the renamed teammate is missing"))?;
        let mut t = Self::shown(t, &self.ais());
        t.insert("builtin".into(), Value::Bool(false));
        let mut out = json!({ "teammate": t, "squads": squads, "schedules": schedules });
        if let Some(target) = target { out["editTarget"] = target.into(); }
        if !not_moved.is_empty() {
            // The teammate and its squads are saved already; the notes files listed stay under the old name, whole.
            eprintln!("[team] renaming {old} to {new}: notes files not moved: {}", not_moved.join("; "));
            out["notesNotMoved"] = json!(not_moved);
        }
        Ok(out)
    }

    /// A teammate's own memory files (runs are told the notes of their teammate's name, `memory::for_run`), for a rename
    /// or a delete at `lvl`. An all-boards teammate: its all-boards file and every board's, except a board with its own
    /// teammate of the name (those are that teammate's, as its squads stay); while such a board teammate is left, the
    /// all-boards file is shared with it. A board teammate: this board's file, and the all-boards one under its name
    /// only when no teammate of that name is left (none for all boards, none on another board): they were told to this
    /// teammate alone. The answer is the same before and after the teammate's own record is changed.
    pub(super) fn own_files(&self, slug: &str, lvl: Level, name: &str) -> memory::OwnFiles {
        let boards = self.dir.list_profiles().map(|ps| ps.iter().filter_map(|p| p.slug().map(str::to_string)).collect::<Vec<_>>()).unwrap_or_default();
        let has_own = |b: &str| layers::find(&self.level_presets(Some(b)), name).is_some();
        if lvl == Level::Global {
            let (own, rest): (Vec<String>, Vec<String>) = boards.into_iter().partition(|b| has_own(b));
            memory::OwnFiles { general: true, general_shared: !own.is_empty(), boards: rest }
        } else {
            let left = layers::find(&self.level_presets(None), name).is_some() || boards.iter().any(|b| b != slug && has_own(b));
            memory::OwnFiles { general: !left, general_shared: false, boards: vec![slug.to_string()] }
        }
    }

    /// The data folder.
    pub fn data_dir(&self) -> &DataDir {
        &self.dir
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
        let (lvl, out) = self.delete_preset_locked(slug, name, level)?;
        self.teammate_changed(slug, lvl, None);
        Ok(out)
    }

    fn delete_preset_locked(&self, slug: &str, name: &str, level: Option<&str>) -> Result<(Level, Value), Fail> {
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
        Ok((lvl, json!({ "reset": reset, "presets": self.teammates(slug) })))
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
        memory::file(&self.dir, slug, role, scope)
    }

    /// `Store.readHuddleNotes`: a role's notes, newest first (`_all` on one board: the board's own file, `memory.rs`).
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
        if self.notes_file(slug, notes::ALL_ROLES, Scope::Repo).exists() {
            roles.push(notes::ALL_ROLES.into());
        }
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
        let mut ns = notes::clean_notes(notes_in).map_err(|e| Fail::new(400, e))?;
        let _l = memory::lock();
        // What the sender doesn't know about a line it kept (its ticket, its mark, that it is an older one) stays.
        let have = self.read_notes(slug, &r, scope);
        for n in &mut ns {
            let k = notes::note_key(&n.text);
            match have.iter().find(|h| notes::note_key(&h.text) == k) {
                Some(h) => {
                    n.ticket = n.ticket.take().or_else(|| h.ticket.clone());
                    n.replies = n.replies.or(h.replies);
                    n.older = h.older && n.by == "you";
                }
                // A line written for every teammate needs no sorting.
                None if memory::in_board_file(&r, scope) => n.replies = n.replies.or(Some(false)),
                None => {}
            }
        }
        let text = memory::to_text(&r, scope, &ns);
        write_text(&self.notes_file(slug, &r, scope), text.as_bytes(), Replace::Atomic, false).map_err(|e| Fail::new(500, e.to_string()))?;
        Ok(self.read_notes(slug, &r, scope))
    }
}
