//! The AIs' own teammates (`aiOf`): made when an AI gets used and has none yet, and kept in step with the board
//! settings older screens and code still use.
//!
//! The teammate's row is what runs use. `profile.json` keeps its older fields (`provider`, `model`, `effort`,
//! `codexModel`...) with the same values, both ways: a save of a teammate writes them (`mirror`), and a change of them
//! in Settings writes the teammate (`board_settings_changed`). So every older reader, and an older version of the
//! board after a rollback, sees what the Team screen says. Before a board has a default teammate nothing is written.
//!
//! One teammate per AI for all boards; a board whose model or effort for that AI differs has its own version.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use ckanban_core::datafile::{formats, parse_json, write_json};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};

use super::ai;
use super::gallery;
use super::jsv::Obj;
use super::layers::{self, Level};
use super::presets::{self, AI_PROMPT};
use super::store::{Fail, Team, WRITES};
use super::moving::MOVED_FILE;
use super::who::{self, DEFAULT_KEY, JOBS_KEY, TEAMMATES_FILE, Who, read_global};
use crate::provider::choice::ai_id;
use crate::provider::{CLAUDE, HELPER_AI, PROVIDER_IDS, board_pick, catalog::provider_setting_keys, provider_name};

/// One write of a board's `profile.json` at a time: the settings route and `mirror` each read it again under this lock
/// and change only their own fields. Taken last, never while waiting for another lock.
pub static PROFILE_WRITES: Mutex<()> = Mutex::new(());

/// The fields of `profile.json` the teammates write.
fn team_keys() -> Vec<&'static str> {
    let mut out = vec![DEFAULT_KEY, "coreOverride", JOBS_KEY, "provider", "taskModels"];
    for ai in PROVIDER_IDS {
        let (m, e) = provider_setting_keys(ai);
        out.extend([m, e]);
    }
    out
}

/// Saves a board's settings as another part of the board changed them (folder setup, the base version): what the
/// teammates write there stays as it is on disk now. Answers what was saved.
pub fn save_profile_keeping_team(root: &Path, slug: &str, mut next: Map<String, Value>) -> Result<Map<String, Value>, String> {
    let _p = PROFILE_WRITES.lock();
    let file = ckanban_core::DataDir::new(root.to_path_buf()).profile_dir(slug).join("profile.json");
    if let Some(now) = read_object_strict(&file)? {
        for k in team_keys() {
            match now.get(k) {
                Some(v) => next.insert(k.into(), v.clone()),
                None => next.shift_remove(k),
            };
        }
    }
    write_json(&file, &Value::Object(next.clone()), formats::PROFILE).map_err(|e| e.to_string())?;
    Ok(next)
}

/// Saves only what `after` changed against `before` (the settings page's save), on top of the file as it is now.
/// Answers what was saved.
pub fn save_profile_changes(root: &Path, slug: &str, before: &Map<String, Value>, after: &Map<String, Value>) -> Result<Map<String, Value>, Fail> {
    let _p = PROFILE_WRITES.lock();
    let file = ckanban_core::DataDir::new(root.to_path_buf()).profile_dir(slug).join("profile.json");
    let mut next = read_object_strict(&file).map_err(|e| Fail::new(500, e))?.ok_or_else(|| Fail::new(404, "Board no longer exists"))?;
    if after.get("taskModels") != before.get("taskModels") && next.get("taskModels") != before.get("taskModels") {
        return Err(Fail::new(409, "Task choices changed during save. Try again."));
    }
    for (k, v) in after.iter().filter(|(k, v)| before.get(*k) != Some(*v)) {
        next.insert(k.clone(), v.clone());
    }
    write_json(&file, &Value::Object(next.clone()), formats::PROFILE).map_err(|e| Fail::new(500, e.to_string()))?;
    Ok(next)
}

/// What an AI's own teammate says it does, until the user writes their own line.
pub const AI_DOES: &str = "Works your tickets and chats";

pub(super) type Settings = (Option<String>, Option<String>);

fn text(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// A board's model and effort for AI `ai` as runs read them. Claude's old effort "ultracode" is `xhigh` (the workflows
/// part stays a board setting of its own).
pub(super) fn settings_of(profile: &Map<String, Value>, ai: &str) -> Settings {
    let (mk, ek) = provider_setting_keys(ai);
    let effort = text(profile, ek).map(|e| if ai == CLAUDE && e == "ultracode" { "xhigh".to_string() } else { e });
    (text(profile, mk), effort)
}

fn row_settings(row: &Obj) -> Settings {
    (text(row, "model"), text(row, "effort"))
}

fn put_settings(row: &mut Obj, (model, effort): &Settings) {
    row.insert("model".into(), model.clone().map(Value::from).unwrap_or(Value::Null));
    row.insert("effort".into(), effort.clone().map(Value::from).unwrap_or(Value::Null));
}

/// The AI a board's tickets start on (`provider`, else Claude).
pub(super) fn board_ai(profile: &Map<String, Value>) -> &'static str {
    profile.get("provider").and_then(Value::as_str).and_then(ai_id).unwrap_or(CLAUDE)
}

/// The name the board shows for `ai`: the user's (`avatars.json`), else "Codex".
pub(super) fn shown_name(root: &Path, ai: &str) -> String {
    let v = std::fs::read_to_string(root.join("avatars.json")).ok().and_then(|t| parse_json(&t));
    let saved = v.as_ref().and_then(|v| v.get(ai)).and_then(|a| a.get("name")).and_then(Value::as_str).map(str::trim);
    saved.filter(|n| !n.is_empty() && n.chars().count() <= 24).map(str::to_string).unwrap_or_else(|| provider_name(ai).to_string())
}

pub(super) fn ai_row(name: &str, ai: &str, label: &str, s: &Settings) -> Obj {
    let mut out = json!({
        "name": name, "prompt": AI_PROMPT, "provider": ai, "model": null, "effort": null, "providerPicked": true, "gallery": null,
        "mode": "tagged", "workspace": "shared", "lead": false, "canEdit": false, "addedBy": null, "addedAt": null,
        "label": label, "does": AI_DOES, "aiOf": ai,
    })
    .as_object()
    .cloned()
    .unwrap_or_default();
    put_settings(&mut out, s);
    out
}

/// A board as the rows are made from it.
pub(super) struct BoardRows {
    pub slug: String,
    pub profile: Map<String, Value>,
    pub rows: Vec<Obj>,
}

/// The most common value; a tie goes to the plainest (`rank` lowest), then the first.
pub(super) fn most_common<T: PartialEq + Clone>(list: &[T], rank: impl Fn(&T) -> usize) -> Option<T> {
    let mut seen: Vec<(T, usize)> = Vec::new();
    for x in list {
        match seen.iter_mut().find(|(y, _)| y == x) {
            Some((_, n)) => *n += 1,
            None => seen.push((x.clone(), 1)),
        }
    }
    seen.into_iter().rev().max_by_key(|(x, n)| (*n, usize::MAX - rank(x))).map(|(x, _)| x)
}

fn free_name(ai: &str, taken: &[String]) -> String {
    gallery::free_name(ai, taken)
}

/// The rows to add so that AI `ai` has its own teammate on each of `boards`, with each board's own model and effort:
/// one for all boards when there is none (the most common settings), and a board's own version where its settings
/// differ. What exists is never changed. `names`: every teammate name in use on any board.
pub(super) fn plan(root: &Path, ai: &str, global: &[Obj], boards: &[BoardRows], names: &[String]) -> (Option<Obj>, Vec<(String, Obj)>) {
    let label = shown_name(root, ai);
    let mut all = global.to_vec();
    let mut new_global = None;
    if !global.iter().any(|r| presets::ai_of(r) == Some(ai)) {
        let used: Vec<Settings> = boards.iter().map(|b| settings_of(&b.profile, ai)).collect();
        let s = most_common(&used, |s| usize::from(s.0.is_some()) + usize::from(s.1.is_some())).unwrap_or_default();
        let taken: Vec<String> = layers::names(global);
        let name = free_name(ai, &taken);
        let row = ai_row(&name, ai, &label, &s);
        all.push(row.clone());
        new_global = Some(row);
    }
    let mut own = Vec::new();
    for b in boards {
        let want = settings_of(&b.profile, ai);
        let merged = Who::new(layers::merge_layers(&[], &all, &b.rows), None, None);
        match merged.of_ai(ai) {
            // Its own version stays as the user has it.
            Some(r) if r.get("source").and_then(Value::as_str) == Some("board") => {}
            Some(r) if row_settings(r) == want => {}
            Some(r) => {
                let mut row = r.clone();
                for k in ["source", "base", "builtin", "updatedAt"] {
                    row.shift_remove(k);
                }
                put_settings(&mut row, &want);
                own.push((b.slug.clone(), row));
            }
            // A teammate of this board's own has the name: the AI's gets another one here.
            None => own.push((b.slug.clone(), ai_row(&free_name(ai, names), ai, &label, &want))),
        }
    }
    (new_global, own)
}

pub(super) const WAITING: &str = "this board's teammates aren't set up yet: one of its files can't be read (the log says which). Put it right, then restart the board";

/// Told when the board itself wrote a board's settings (the open pages hear it): (slug, the settings).
pub type BoardSaved = Arc<dyn Fn(&str, &Map<String, Value>) + Send + Sync>;
/// Told when an AI's own teammate gets another plain name: (AI id, the name). `avatars.json` keeps the same one.
pub type LabelSaved = Arc<dyn Fn(&str, &str) + Send + Sync>;

#[derive(Default)]
pub struct Hooks {
    pub board_saved: Option<BoardSaved>,
    pub label_saved: Option<LabelSaved>,
}

impl Team {
    /// The AI teammate `r` runs on: its own, or for an older one saved without any the one it gets now (`runs_on`).
    pub fn ai_for(&self, r: &Obj) -> Option<&'static str> {
        let saved = |r: &Obj| r.get("provider").and_then(Value::as_str).and_then(ai_id);
        saved(r).or_else(|| saved(&runs_on(r, &self.ais())))
    }

    pub fn set_board_saved(&self, f: BoardSaved) {
        self.ai_hooks.write().board_saved = Some(f);
    }

    pub fn set_label_saved(&self, f: LabelSaved) {
        self.ai_hooks.write().label_saved = Some(f);
    }

    /// The board's teammates, its default and its jobs, from memory while the files are as they were (five file stamps
    /// per call, nothing per ticket). Blocking when one changed. A board the one-time move hasn't done, or whose
    /// teammates can't be read: `Who::waiting`.
    pub fn who(&self, slug: &str) -> Arc<Who> {
        let files = [
            self.level_file(None, "huddle-presets.json"),
            self.level_file(Some(slug), "huddle-presets.json"),
            self.dir.root.join(TEAMMATES_FILE),
            self.level_file(Some(slug), "profile.json"),
            self.dir.root.join(MOVED_FILE),
        ];
        let mut now = who::stamps(&files);
        now.extend(who::stamps(&[self.dir.root.join("bots-v1/active/index.json")]));
        if let Some((at, w)) = self.kept_who.lock().get(slug)
            && *at == now
        {
            return w.clone();
        }
        let w = Arc::new(if let Some(w) = self.personal_who(Some(slug)) {
            w
        } else if self.settings_only(slug, &files) {
            Who::waiting(self.own_teammates(slug))
        } else {
            self.who_saved(slug)
        });
        self.kept_who.lock().insert(slug.to_string(), (now, w.clone()));
        w
    }

    /// The teammates as saved, also while the board waits for its move.
    pub(super) fn who_saved(&self, slug: &str) -> Who {
        Who::new(self.own_teammates(slug), read_global(&self.dir.root).as_ref(), self.profile_map(slug).as_ref())
    }

    /// `files`: as in `who`.
    fn settings_only(&self, slug: &str, files: &[std::path::PathBuf; 5]) -> bool {
        let moved = matches!(read_object_strict(&files[4]), Ok(Some(m)) if !m.get("left").and_then(Value::as_array).is_some_and(|l| l.iter().any(|b| b.as_str() == Some(slug))));
        !moved || read_list_strict(&files[0]).is_err() || read_list_strict(&files[1]).is_err() || read_object_strict(&files[2]).is_err()
    }

    /// Every moved board whose files read, with its settings and its own rows.
    pub(super) fn board_rows(&self) -> Vec<BoardRows> {
        self.boards().into_iter().filter(|b| !self.who(b).is_waiting()).filter_map(|slug| Some(BoardRows { profile: self.profile_map(&slug)?, rows: self.level_presets(Some(&slug)), slug })).collect()
    }

    pub fn boards(&self) -> Vec<String> {
        self.dir.list_profiles().map(|ps| ps.iter().filter_map(|p| p.slug().map(str::to_string)).collect()).unwrap_or_default()
    }

    /// AI `ai`'s own teammate on this board, made now when there is none (a mention of an AI nobody used yet, or one
    /// whose teammate was deleted): for all boards, and a version of its own where a board's settings differ.
    pub fn ensure_ai(&self, slug: &str, ai: &str) -> Result<Obj, Fail> {
        let Some(ai) = ai_id(ai) else { return Err(Fail::new(400, format!("\"{ai}\" is not an AI"))) };
        if let Some(why) = crate::provider::in_use::refusal(ai) {
            return Err(Fail::new(409, why));
        }
        if let Some(r) = self.who(slug).of_ai(ai) {
            return Ok(r.clone());
        }
        {
            let _w = WRITES.lock();
            if self.who(slug).is_waiting() {
                return Err(Fail::new(409, WAITING));
            }
            // Asked twice at once: the second finds the first one's.
            if self.who(slug).of_ai(ai).is_none() {
                let (global, boards) = (self.level_presets(None), self.board_rows());
                let names: Vec<String> = layers::names(&global).into_iter().chain(boards.iter().flat_map(|b| layers::names(&b.rows))).collect();
                let (new, own) = plan(&self.dir.root, ai, &global, &boards, &names);
                if let Some(r) = new {
                    self.add_rows(None, vec![r])?;
                }
                for (b, r) in own {
                    self.add_rows(Some(&b), vec![r])?;
                }
            }
        }
        self.who(slug).of_ai(ai).cloned().ok_or_else(|| Fail::new(500, format!("couldn't make a teammate for {}", provider_name(ai))))
    }

    /// Adds rows to one level's file, leaving everything else in it as it is (also entries this version doesn't read).
    /// A damaged file is refused, never written over. Called under `WRITES`.
    pub(super) fn add_rows(&self, slug: Option<&str>, rows: Vec<Obj>) -> Result<(), Fail> {
        if rows.is_empty() {
            return Ok(());
        }
        let file = self.level_file(slug, "huddle-presets.json");
        let mut list = read_list_strict(&file).map_err(|e| Fail::new(500, e))?;
        list.extend(rows.into_iter().map(Value::Object));
        let list = Value::Array(list);
        write_json(&file, &list, formats::HUDDLE_PRESETS).map_err(|e| Fail::new(500, e.to_string()))?;
        self.keep_rows(&file, list.as_array().map(Vec::as_slice).unwrap_or_default());
        Ok(())
    }

    /// The user changed the board's AI settings (`before` -> `after`, as `PATCH /api/profiles/:slug` has them): the
    /// teammates follow. A changed model or effort goes to that AI's teammate on this board (its own version, made from
    /// the one for all boards when it has none), another default AI makes that AI's teammate the default, another AI for
    /// short answers takes the small jobs. Nothing before the board has a default teammate.
    pub fn board_settings_changed(&self, slug: &str, before: &Map<String, Value>, after: &Map<String, Value>) -> Result<(), Fail> {
        if self.personal_enabled() {
            return Ok(());
        }
        // The one-time move holds this lock from its first read to its marker: a change made meanwhile comes after it.
        let waiting = {
            let _w = WRITES.lock();
            let who = self.who(slug);
            if !who.is_waiting() && who.default().is_none() {
                return Ok(());
            }
            who.is_waiting()
        };
        // A board that waits for the move: its settings are the truth, and what an earlier try already wrote follows.
        if waiting {
            return self.waiting_settings_changed(slug, before, after);
        }
        for ai in PROVIDER_IDS {
            let want = settings_of(after, ai);
            if settings_of(before, ai) == want {
                continue;
            }
            let _w = WRITES.lock();
            let who = self.who(slug);
            let Some(r) = who.of_ai(ai).filter(|r| row_settings(r) != want) else { continue };
            let name = r.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let mut list = self.level_presets(Some(slug));
            let mut row = layers::find(&list, &name).cloned().unwrap_or_else(|| {
                let mut r = r.clone();
                for k in ["source", "base", "builtin"] {
                    r.shift_remove(k);
                }
                r
            });
            put_settings(&mut row, &want);
            row.insert("updatedAt".into(), Value::from(ckanban_core::time::iso(ckanban_core::time::now_ms())));
            list = layers::with_item(&list, row);
            self.write_list(&self.level_file(Some(slug), "huddle-presets.json"), &list)?;
        }
        if board_ai(before) != board_ai(after) {
            let r = self.ensure_ai(slug, board_ai(after))?;
            let _n = self.naming();
            let _w = WRITES.lock();
            self.patch_board(slug, |p, who| { if who.core_agent.is_none() { set_board_default(p, who, &r); } })?;
        }
        let helper = |p| board_pick(Some(p), HELPER_AI);
        if helper(before) != helper(after) {
            let r = self.ensure_ai(slug, helper(after))?;
            self.patch_board(slug, |p, _| set_board_job(p, "small", &r))?;
        }
        Ok(())
    }

    /// `board_settings_changed` before the board is moved: its own versions of the AIs' teammates from a move that was cut
    /// off take the new model and effort (the move never changes one that exists), and its default and small jobs are
    /// worked out again from the settings. A file that can't be read is left as it is.
    fn waiting_settings_changed(&self, slug: &str, before: &Map<String, Value>, after: &Map<String, Value>) -> Result<(), Fail> {
        let file = self.level_file(Some(slug), "huddle-presets.json");
        {
            let _w = WRITES.lock();
            if let Ok(mut list) = read_list_strict(&file) {
                let was = list.clone();
                for ai in PROVIDER_IDS.into_iter().filter(|ai| settings_of(before, ai) != settings_of(after, ai)) {
                    for r in list.iter_mut().filter_map(Value::as_object_mut).filter(|r| presets::ai_of(r) == Some(ai)) {
                        put_settings(r, &settings_of(after, ai));
                    }
                }
                if list != was {
                    write_json(&file, &Value::Array(list), formats::HUDDLE_PRESETS).map_err(|e| Fail::new(500, e.to_string()))?;
                }
            }
        }
        let helper = |p| board_pick(Some(p), HELPER_AI);
        let (start, small) = (board_ai(before) != board_ai(after), helper(before) != helper(after));
        let who = self.who_saved(slug);
        self.patch_board(slug, |p, _| {
            if start && p.contains_key(DEFAULT_KEY) {
                match who.of_ai(board_ai(after)) {
                    Some(r) => p.insert(DEFAULT_KEY.into(), r.get("name").cloned().unwrap_or(Value::Null)),
                    None => p.shift_remove(DEFAULT_KEY),
                };
            }
            if small && p.contains_key(JOBS_KEY) {
                match who.of_ai(helper(after)) {
                    Some(r) => set_board_job(p, "small", r),
                    None => {
                        p.shift_remove(JOBS_KEY);
                    }
                }
            }
        })
    }

    pub fn set_core(&self, slug: &str, name: &str) -> Result<(), Fail> {
        self.save_defaults(slug, "core", name, None, None)
    }

    pub fn inherit_core(&self, slug: &str) -> Result<(), Fail> {
        self.save_defaults(slug, "inherit", "", None, None)
    }

    /// Serialize with the last removal check, rename and other picks. The profile lock is
    /// last. Validate both rows before writing either file and notify only after both succeed.
    pub(super) fn save_defaults(&self, slug: &str, scope: &str, name: &str, local: Option<&Value>, expected: Option<&Value>) -> Result<(), Fail> {
        if self.personal_enabled() {
            return self.bot_default(slug, scope, name, local, expected);
        }
        let _n = self.naming_closed();
        let _w = WRITES.lock();
        if !self.has_board(slug) {
            return Err(Fail::new(404, format!("board {slug} not found")));
        }
        if self.who(slug).is_waiting() {
            return Err(Fail::new(409, WAITING));
        }
        let rows = self.own_teammates(slug);
        let global = read_global(&self.dir.root);
        let ais = if scope == "board" { self.ais() } else { vec![] };
        let file = self.level_file(Some(slug), "profile.json");
        let _p = PROFILE_WRITES.lock();
        let before = read_object_strict(&file).map_err(|e| Fail::new(500, e))?.ok_or_else(|| Fail::new(404, "Board no longer exists"))?;
        let who = Who::new(rows, global.as_ref(), Some(&before));
        let current = who.starter().or_else(|| who.default()?.get("name")?.as_str());
        if let Some(e) = expected
            && *e != json!({"coreRevision":who.core_revision,"boardOverride":who.board_override,"default":current})
        {
            return Err(Fail::new(409, "Someone changed the defaults. Check the latest choices and try again."));
        }
        let mut next = before.clone();
        let name = presets::preset_name(name);
        let row = |n: &str| who.get(n).ok_or_else(|| Fail::new(404, format!("no teammate \"{n}\" on this board")));
        let legacy = scope == "board" && who.core_agent.is_none();
        let inherit = |p: &mut Obj| {
            if global.as_ref().is_some_and(|g| g.contains_key("keepNamedDefaults")) || who.core_agent.is_none() {
                p.insert("coreOverride".into(), Value::Null);
            } else {
                p.shift_remove("coreOverride");
            }
        };
        match scope {
            "core" => {
                let shared = row(&name)?;
                if !["source", "base"].iter().any(|k| shared.get(*k).and_then(Value::as_str) == Some("global")) {
                    return Err(Fail::new(400, "Choose a teammate shared by all boards"));
                }
                match local {
                    None => {}
                    Some(Value::Null) => { inherit(&mut next); }
                    Some(Value::String(n)) => { row(n)?; next.insert("coreOverride".into(), n.clone().into()); }
                    _ => return Err(Fail::new(400, "Choose a board teammate or use the core agent")),
                }
            }
            "inherit" => { inherit(&mut next); }
            "board" => set_board_default(&mut next, &who, &runs_on(row(&name)?, &ais)),
            _ => return Err(Fail::new(400, "Unknown default scope")),
        }
        let save = |p: &Obj| write_json(&file, &Value::Object(p.clone()), formats::PROFILE).map_err(|e| Fail::new(500, e.to_string()));
        if next != before {
            save(&next)?;
        }
        if scope == "core" && who.core_agent.as_ref() != Some(&name)
            && let Err(e) = self.patch_global(|m| {
                if !m.contains_key("coreAgent") {
                    m.insert("keepNamedDefaults".into(), true.into());
                }
                m.insert("coreAgent".into(), name.into());
                bump_core(m);
            })
        {
            if next != before && save(&before).is_err() {
                return Err(Fail::new(500, "The board choice was saved but the core agent was not. Check both choices."));
            }
            return Err(e);
        }
        drop(_p);
        drop(_w);
        if next != before && let Some(h) = self.ai_hooks.read().board_saved.clone() {
            h(slug, &next);
        }
        if legacy {
            self.mirror_on(slug, &ais)?;
        }
        Ok(())
    }

    /// Makes `name` the default teammate: on this board, or (`Level::Global`) on every board without its own pick. The
    /// board's AI setting follows, so new tickets run on that teammate's AI.
    pub fn set_default(&self, slug: &str, name: &str, level: Level) -> Result<Arc<Who>, Fail> {
        if self.personal_enabled() {
            self.save_defaults(slug, level.name(), name, None, None)?;
            return Ok(self.who(slug));
        }
        if level == Level::Board {
            self.save_defaults(slug, "board", name, None, None)?;
            return Ok(self.who(slug));
        }
        let guard = self.naming_closed();
        if !self.has_board(slug) {
            return Err(Fail::new(404, format!("board {slug} not found")));
        }
        let name = presets::preset_name(name);
        let who = self.who(slug);
        let Some(row) = who.get(&name) else { return Err(Fail::new(404, format!("no teammate \"{name}\" on this board"))) };
        if who.is_waiting() {
            return Err(Fail::new(409, WAITING));
        }
        if who.core_agent.is_some() {
            drop(guard);
            self.set_core(slug, &name)?;
            return Ok(self.who(slug));
        }
        // An older one saved without an AI: the one it runs on now, which new tickets then start on.
        let ais = self.ais();
        let row = runs_on(row, &ais);
        if row.get("source").and_then(Value::as_str) != Some("global") && row.get("base").and_then(Value::as_str) != Some("global") {
            return Err(Fail::new(400, format!("@{name} is only on this board, so it can't be the default for all boards")));
        }
        {
            let _w = WRITES.lock();
            self.patch_global(|m| {
                m.insert("default".into(), Value::from(name.clone()));
            })?;
        }
        self.patch_board(slug, |p, _| {
            p.shift_remove(DEFAULT_KEY);
        })?;
        for b in self.boards() {
            self.mirror_on(&b, &ais)?;
        }
        self.mirror_on(slug, &ais)?;
        Ok(self.who(slug))
    }

    /// Changes `teammates.json`, keeping what it doesn't know. A damaged file is refused. Called under `WRITES`.
    pub(super) fn patch_global(&self, f: impl FnOnce(&mut Map<String, Value>)) -> Result<(), Fail> {
        let file = self.dir.root.join(TEAMMATES_FILE);
        let mut m = read_object_strict(&file).map_err(|e| Fail::new(500, e))?.unwrap_or_default();
        let before = m.clone();
        f(&mut m);
        if m == before {
            return Ok(());
        }
        write_json(&file, &Value::Object(m), formats::PROFILE).map_err(|e| Fail::new(500, e.to_string()))
    }

    /// Changes one board's `profile.json` (read again under its lock); written, and told to the open pages, only when
    /// something changed.
    pub(super) fn patch_board(&self, slug: &str, f: impl FnOnce(&mut Map<String, Value>, &Who)) -> Result<(), Fail> {
        let who = self.who(slug);
        let saved = {
            let _p = PROFILE_WRITES.lock();
            let file = self.level_file(Some(slug), "profile.json");
            let Some(before) = read_object_strict(&file).map_err(|e| Fail::new(500, e))? else { return Ok(()) };
            let mut next = before.clone();
            f(&mut next, &who);
            if next == before {
                return Ok(());
            }
            write_json(&file, &Value::Object(next.clone()), formats::PROFILE).map_err(|e| Fail::new(500, e.to_string()))?;
            next
        };
        if let Some(h) = self.ai_hooks.read().board_saved.clone() {
            h(slug, &saved);
        }
        Ok(())
    }

    /// Writes what this board's teammates say into its older settings: each AI's model and effort from that AI's own
    /// teammate, the board's AI from its default teammate (an older one without an AI leaves it). Only what differs, and
    /// nothing on a board that waits for its move or whose teammates can't be read.
    pub fn mirror(&self, slug: &str) -> Result<(), Fail> {
        if self.personal_enabled() {
            return Ok(());
        }
        self.mirror_on(slug, &[])
    }

    /// `mirror`; `ais`: the AIs now, to settle a default teammate saved without one.
    fn mirror_on(&self, slug: &str, ais: &[crate::provider::choice::AiInfo]) -> Result<(), Fail> {
        self.patch_board(slug, |p, who| {
            let Some(default) = who.default().map(|d| if ais.is_empty() { d.clone() } else { runs_on(d, ais) }) else { return };
            for ai in PROVIDER_IDS {
                let Some(r) = who.of_ai(ai) else { continue };
                let (want, have) = (row_settings(r), settings_of(p, ai));
                let (mk, ek) = provider_setting_keys(ai);
                for (k, want, have) in [(mk, want.0, have.0), (ek, want.1, have.1)] {
                    if want != have {
                        p.insert(k.into(), want.map(Value::from).unwrap_or(Value::Null));
                    }
                }
            }
            if let Some(ai) = default.get("provider").and_then(Value::as_str).and_then(ai_id)
                && ai != board_ai(p)
            {
                p.insert("provider".into(), Value::from(ai));
            }
            // The older setting for short answers: the AI of the teammate that has the small jobs.
            let small = who.saved_job(super::jobs::SMALL).and_then(|r| r.get("provider")).and_then(Value::as_str).and_then(ai_id);
            if let Some(ai) = small.filter(|ai| super::jobs::job_refusal(super::jobs::SMALL, ai).is_none() && *ai != board_pick(Some(p), HELPER_AI)) {
                p.insert(HELPER_AI.into(), Value::from(ai));
            }
        })
    }

    /// After a teammate was saved, renamed or deleted at `level`: the older settings of the boards that see it, and an
    /// AI's plain name, follow.
    pub(super) fn teammate_changed(&self, slug: &str, level: Level, label: Option<(&'static str, String)>) {
        let boards = if level == Level::Global { self.boards() } else { vec![slug.to_string()] };
        for b in boards {
            if let Err(e) = self.mirror(&b) {
                eprintln!("[team] {b}: the board's settings don't follow its teammates: {}", e.message);
            }
        }
        if let Some((ai, name)) = label
            && let Some(h) = self.ai_hooks.read().label_saved.clone()
        {
            h(ai, &name);
        }
    }

    /// The user gave an AI another name in the older Team tab (`PUT /api/avatars/codex/name`): its teammate's plain
    /// name follows, at every level that has one.
    pub fn ai_renamed(&self, ai: &str) -> Result<(), Fail> {
        if self.personal_enabled() {
            return Ok(());
        }
        let label = shown_name(&self.dir.root, ai);
        let _w = WRITES.lock();
        let mut levels: Vec<Option<String>> = vec![None];
        levels.extend(self.boards().into_iter().map(Some));
        for l in levels {
            let mut list = self.level_presets(l.as_deref());
            let mut changed = false;
            for r in list.iter_mut().filter(|r| presets::ai_of(r) == Some(ai)) {
                if r.get("label").and_then(Value::as_str) != Some(label.as_str()) {
                    r.insert("label".into(), Value::from(label.clone()));
                    changed = true;
                }
            }
            if changed {
                self.write_list(&self.level_file(l.as_deref(), "huddle-presets.json"), &list)?;
            }
        }
        Ok(())
    }

    /// A renamed teammate stays the default and keeps its jobs and kinds of task. Called after its row is written, under `WRITES`.
    pub(super) fn rename_picks(&self, slug: &str, level: Level, old: &str, new: &str) -> Result<(), Fail> {
        let swap = |v: Option<&mut Value>| {
            if let Some(v) = v
                && v.as_str() == Some(old)
            {
                *v = Value::from(new);
            }
        };
        let swap_jobs = |v: Option<&mut Value>| {
            if let Some(Value::Object(m)) = v {
                m.values_mut().for_each(|v| swap(Some(v)));
            }
        };
        let was_core = read_global(&self.dir.root).is_some_and(|g| g.get("coreAgent").and_then(Value::as_str) == Some(old));
        if level == Level::Global {
            self.patch_global(|m| {
                if was_core { bump_core(m); }
                swap(m.get_mut("default"));
                swap(m.get_mut("coreAgent"));
                swap_jobs(m.get_mut("jobs"));
            })?;
            let _p = PROFILE_WRITES.lock();
            let file = self.dir.root.join("team-defaults.json");
            if let Some(mut defaults) = read_object_strict(&file).map_err(|e| Fail::new(500, e))?
                && let Some(Value::Object(rows)) = defaults.get_mut("taskModels")
                && rows.values().any(|r| r.get("teammate").and_then(Value::as_str) == Some(old))
            {
                rows.values_mut().for_each(|r| swap(r.get_mut("teammate")));
                write_json(&file, &Value::Object(defaults), formats::PROFILE).map_err(|e| Fail::new(500, e.to_string()))?;
            }
        }
        let boards = if level == Level::Global { self.boards() } else { vec![slug.to_string()] };
        for b in boards {
            // A board with its own teammate of the old name means that one.
            if level == Level::Global && layers::find(&self.level_presets(Some(&b)), old).is_some() {
                if was_core {
                    self.patch_board(&b, |p, _| { p.entry("coreOverride").or_insert_with(|| old.into()); })?;
                }
                continue;
            }
            let was_default = level == Level::Board && self.dir.root.join(TEAMMATES_FILE).exists() && read_global(&self.dir.root).is_some_and(|g| g.get("default").and_then(Value::as_str) == Some(old));
            self.patch_board(&b, |p, _| {
                // The all-boards default under the old name was this board's version of it: it stays this one here.
                if was_default && !p.get(DEFAULT_KEY).is_some_and(Value::is_string) {
                    p.insert(DEFAULT_KEY.into(), Value::from(new));
                }
                swap(p.get_mut(DEFAULT_KEY));
                if level == Level::Board && was_core {
                    p.entry("coreOverride").or_insert_with(|| new.into());
                }
                swap(p.get_mut("coreOverride"));
                swap_jobs(p.get_mut(JOBS_KEY));
                // "Who does tasks": the rows that name it.
                if let Some(Value::Object(rows)) = p.get_mut("taskModels") {
                    rows.values_mut().for_each(|r| swap(r.get_mut("teammate")));
                }
            })?;
        }
        Ok(())
    }
}

pub(super) fn bump_core(m: &mut Obj) {
    let revision = m.get("coreRevision").and_then(Value::as_u64).unwrap_or_default();
    m.insert("coreRevision".into(), revision.wrapping_add(1).into());
}

fn set_board_default(p: &mut Map<String, Value>, who: &Who, row: &Obj) {
    if who.core_agent.is_some() {
        p.insert("coreOverride".into(), row.get("name").cloned().unwrap_or(Value::Null));
        return;
    }
    p.insert(DEFAULT_KEY.into(), row.get("name").cloned().unwrap_or(Value::Null));
    if let Some(ai) = row.get("provider").and_then(Value::as_str).and_then(ai_id)
        && ai != board_ai(p)
    {
        p.insert("provider".into(), Value::from(ai));
    }
}

pub(super) fn set_board_job(p: &mut Map<String, Value>, job: &str, row: &Obj) {
    let mut jobs = p.get(JOBS_KEY).and_then(Value::as_object).cloned().unwrap_or_default();
    jobs.insert(job.into(), row.get("name").cloned().unwrap_or(Value::Null));
    p.insert(JOBS_KEY.into(), Value::Object(jobs));
}

/// A JSON list as it is in the file. Missing: empty; one that can't be read or isn't a list is an error.
pub(super) fn read_list_strict(file: &Path) -> Result<Vec<Value>, String> {
    match read_strict(file)? {
        None => Ok(Vec::new()),
        Some(Value::Array(a)) => Ok(a),
        Some(_) => Err(format!("{} isn't a list", file.display())),
    }
}

pub(super) fn read_object_strict(file: &Path) -> Result<Option<Map<String, Value>>, String> {
    match read_strict(file)? {
        None => Ok(None),
        Some(Value::Object(m)) => Ok(Some(m)),
        Some(_) => Err(format!("{} isn't what the board wrote there", file.display())),
    }
}

fn read_strict(file: &Path) -> Result<Option<Value>, String> {
    match std::fs::read_to_string(file) {
        Ok(t) => parse_json(&t).map(Some).ok_or_else(|| format!("{} can't be read (not valid JSON)", file.display())),
        // NotADirectory: a loose file between the boards' folders.
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(format!("{}: {e}", file.display())),
    }
}

/// A teammate as it runs now: an older row saved without an AI gets one, with a model and effort that AI takes. What
/// the list shows, and what a run at its desk takes.
pub fn runs_on(row: &Obj, ais: &[crate::provider::choice::AiInfo]) -> Obj {
    let mut r = row.clone();
    ai::resolve(&mut r, ais);
    r
}

pub(super) type KeptWho = Mutex<HashMap<String, (Vec<who::Stamp>, Arc<Who>)>>;
