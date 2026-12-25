//! What Dreaming can change beside the memory: a text of a teammate, snippet, squad, skill, schedule, automation, alert rule
//! or project file, read and written through the board's own services. Every write names the text it takes the place
//! of, so a change made meanwhile is never written over. Blocking.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::project::{self, Project};
use super::store::{Obj, s};
use super::Dreaming;
use crate::team::bots::{Page, Store};
use crate::team::notes::note_key;
use crate::tickets::files as snippets;

/// One text, or one thing that can be switched off. Saved with a change, so Undo finds it again.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Thing {
    /// file, teammate, snippet, squad, skill, schedule, automation or alert.
    pub kind: String,
    /// The board it was found on (some services are asked per board).
    pub board: String,
    /// It belongs to all boards.
    pub all: bool,
    /// A path, a handle, an id.
    pub id: String,
    /// Which text of it, when it has several.
    pub field: String,
}

impl Thing {
    pub fn to_json(&self) -> Value {
        json!({ "kind": self.kind, "board": self.board, "all": self.all, "id": self.id, "field": self.field })
    }
    pub fn from_json(v: &Value) -> Thing {
        let t = |k: &str| s(v, k).to_string();
        Thing { kind: t("kind"), board: t("board"), all: v["all"] == true, id: t("id"), field: t("field") }
    }
}

fn text(o: &Map<String, Value>, k: &str) -> String {
    o.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

fn patch(k: &str, v: impl Into<Value>) -> Obj {
    let mut m = Map::new();
    m.insert(k.into(), v.into());
    m
}

/// Who a schedule's history names for these changes; the Schedules page shows it as "Dreaming".
fn dreaming() -> Value {
    json!({ "ticketId": "dreaming" })
}

const CHANGED: &str = "This text has changed since.";

impl Dreaming {
    /// The board's project folder, and what a change of it has to know.
    pub(crate) fn project(&self, board: &str) -> Result<Project, String> {
        let dir = self.data();
        let p = dir.profile(board).ok_or("That board is gone.")?;
        let folder = PathBuf::from(p.record.str("path").unwrap_or(""));
        if !folder.is_dir() {
            return Err("The project's folder isn't there right now.".into());
        }
        Ok(Project { folder, base: p.record.str("baseBranch").map(str::to_string) })
    }

    fn bots(&self) -> Store {
        Store::new(&self.d.core.root)
    }

    /// The whole text now, None when the thing is gone.
    pub(crate) fn text_of(&self, t: &Thing) -> Result<Option<String>, String> {
        let root = &self.d.core.root;
        Ok(match t.kind.as_str() {
            "file" => read_file(&project::may_write(&self.project(&t.board)?.folder, &t.id)?)?,
            "skill" => read_file(&self.skill_file(t)?)?,
            "teammate" if self.d.team.personal_enabled() => {
                let page = if t.all { Page::Soul } else { Page::BoardSoul(&t.board) };
                self.bots().get(&t.id, page).ok().map(|d| d.text)
            }
            "teammate" => self.preset(t).map(|p| text(&p, "prompt")),
            "snippet" => snippets::list_snippets(root, None).iter().find(|x| s(x, "id") == t.id).map(|x| s(x, "text").to_string()),
            "squad" => self.d.team.level_templates((!t.all).then_some(t.board.as_str())).iter().find(|x| text(x, "name") == t.id).map(|x| text(x, &t.field)),
            "schedule" => self.d.schedules.get_schedule(&t.board, &t.id).ok().map(|x| text(&x, &t.field)),
            "automation" => self.d.schedules.get_loop(&t.board, &t.id).ok().map(|x| text(&x, "instructions")),
            "alert" => self.d.helper.runner.settings.get().feedback.iter().find(|x| s(x, "id") == t.id).map(|x| s(x, "text").to_string()),
            k => return Err(format!("{k} has no text to change")),
        })
    }

    fn preset(&self, t: &Thing) -> Option<Obj> {
        self.d.team.level_presets((!t.all).then_some(t.board.as_str())).into_iter().find(|p| text(p, "name") == t.id)
    }

    /// A skill of the project (`.claude/skills/x/SKILL.md`) or, for all boards, one in the user's own Claude folder.
    fn skill_file(&self, t: &Thing) -> Result<PathBuf, String> {
        if !t.all {
            return project::may_write(&self.project(&t.board)?.folder, &t.id);
        }
        let home = crate::provider::claude::history::files::config_dir().join("skills");
        let file = home.join(&t.id).join("SKILL.md");
        // A linked skill belongs to whatever it is linked from.
        let linked = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink());
        if t.id.contains('/') || t.id.starts_with('.') || linked(&home.join(&t.id)) || linked(&file) {
            return Err("That skill is kept somewhere else.".into());
        }
        Ok(file)
    }

    /// Puts `new` in the place of the whole text `old`. `note`: one line that says what changed (a commit's).
    pub(crate) fn put_text(&self, t: &Thing, old: &str, new: &str, note: &str) -> Result<(), String> {
        if t.kind == "file" || (t.kind == "skill" && !t.all) {
            return self.project(&t.board)?.write(&t.id, Some(old), Some(new), note);
        }
        if self.text_of(t)?.as_deref() != Some(old) {
            return Err(CHANGED.into());
        }
        match t.kind.as_str() {
            "skill" => ckanban_core::atomic::atomic_write(&self.skill_file(t)?, new).map_err(|e| e.to_string()),
            "teammate" if self.d.team.personal_enabled() => {
                let (b, page) = (self.bots(), if t.all { Page::Soul } else { Page::BoardSoul(&t.board) });
                let now = b.get(&t.id, page).map_err(|e| e.to_string())?;
                if now.text != old {
                    return Err(CHANGED.into());
                }
                b.update(&t.id, page, now.revision, new.into()).map(|_| ()).map_err(|e| e.to_string())?;
                self.d.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
                Ok(())
            }
            "teammate" => {
                let scope = if t.all { "global" } else { "board" };
                self.d.team.edit_teammate(&t.board, &json!({ "name": t.id, "prompt": new, "scope": scope })).map(|_| ()).map_err(|e| e.message)
            }
            "snippet" => snippets::update_snippet(&self.d.core.root, &t.id, &json!({ "text": new }), &self.d.core.bus).map(|_| ()).map_err(|(_, e)| e),
            "squad" => {
                let mut m = patch("name", t.id.as_str());
                m.insert(t.field.clone(), new.into());
                self.d.team.save_template(&t.board, Some(&Value::Object(m)), Some(&json!(if t.all { "global" } else { "board" }))).map(|_| ()).map_err(|e| e.message)
            }
            "schedule" => self.d.schedules.update_schedule(&t.board, &t.id, &patch(&t.field, new), &dreaming()).map(|_| ()).map_err(|(_, e)| e),
            "automation" => self.d.schedules.update_loop(&t.board, &t.id, &patch("instructions", new), false).map(|_| ()).map_err(|(_, e)| e),
            "alert" => {
                self.d.helper.runner.settings.change_feedback(&t.id, old, new)?;
                self.d.core.bus.emit_json(json!({ "type": "helper.updated" }));
                Ok(())
            }
            k => Err(format!("{k} can't be changed")),
        }
    }

    /// A project's file whose new text is there after a stop, but maybe not in the version history yet.
    pub(crate) fn finish(&self, t: &Thing, ours: &dyn Fn(Option<&str>) -> bool, note: &str) -> Result<(), String> {
        if t.kind != "file" && (t.kind != "skill" || t.all) {
            return Ok(());
        }
        self.project(&t.board)?.finish(&t.id, ours, note)
    }

    /// Whether it is on (a schedule, an automation) or on the team (a teammate); None when it is gone or has no switch.
    pub(crate) fn is_on(&self, t: &Thing) -> Option<bool> {
        let on = |o: Obj| o.get("enabled") == Some(&Value::Bool(true));
        match t.kind.as_str() {
            "schedule" => self.d.schedules.get_schedule(&t.board, &t.id).ok().map(on),
            "automation" => self.d.schedules.get_loop(&t.board, &t.id).ok().map(on),
            "teammate" if self.d.team.personal_enabled() => {
                let w = self.d.team.who(&t.board);
                let is = |r: &Obj| text(r, "name") == t.id;
                if w.rows.iter().any(is) { Some(true) } else { w.archive.iter().any(is).then_some(false) }
            }
            _ => None,
        }
    }

    pub(crate) fn switch(&self, t: &Thing, on: bool) -> Result<(), String> {
        match t.kind.as_str() {
            "schedule" => self.d.schedules.update_schedule(&t.board, &t.id, &patch("enabled", on), &dreaming()).map(|_| ()).map_err(|(_, e)| e),
            "automation" => self.d.schedules.update_loop(&t.board, &t.id, &patch("enabled", on), false).map(|_| ()).map_err(|(_, e)| e),
            "teammate" => {
                let (revision, _) = self.bots().status().map_err(|e| e.to_string())?;
                self.d.team.hide_bot(&t.board, &t.id, !on, revision).map_err(|e| e.message)?;
                self.d.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
                Ok(())
            }
            k => Err(format!("{k} can't be switched off")),
        }
    }

    /// Makes a new thing for one board: a snippet, a teammate, a skill of the project, an alert rule. `name`: its handle.
    /// `resumed`: a stop came after it began to be made.
    pub(crate) fn make(&self, kind: &str, board: &str, name: &str, does: &str, body: &str, note: &str, resumed: bool) -> Result<Thing, String> {
        let mut t = Thing { kind: kind.into(), board: board.into(), id: name.into(), ..Default::default() };
        match kind {
            "snippet" => {
                let v = snippets::create_snippet(&self.d.core.root, &json!({ "name": name, "text": body, "scope": board }), &self.d.core.bus).map_err(|(_, e)| e)?;
                t.id = s(&v, "id").to_string();
            }
            "teammate" if self.d.team.personal_enabled() => {
                let roster = self.bots().list(Some(board)).map_err(|e| e.to_string())?;
                // Made just before a stop, still without its instructions.
                let empty = |id: &str| [Page::Soul, Page::BoardSoul(board)].into_iter().all(|p| self.bots().get(id, p).is_ok_and(|d| d.text.trim().is_empty()));
                if resumed && let Some(b) = roster.bots.iter().find(|b| b.profile.name == name && b.profile.does == does && empty(&b.id)) {
                    t.id = b.id.clone();
                    let now = self.bots().get(&t.id, Page::BoardSoul(board)).map_err(|e| e.to_string())?.revision;
                    self.bots().update(&t.id, Page::BoardSoul(board), now, body.into()).map_err(|e| e.to_string())?;
                    return Ok(t);
                }
                let ai = roster.default.as_deref().and_then(|d| roster.select(d).ok()).or(roster.bots.first()).map(|b| b.profile.agent.provider.clone()).ok_or("There is no teammate yet to take the AI from.")?;
                let row = self.d.team.create_teammate(board, &json!({ "handle": name, "label": name, "does": does, "provider": ai })).map_err(|e| e.message)?.1;
                t.id = text(&row, "name");
                super::test_stop("teammate created");
                self.bots().update(&t.id, Page::BoardSoul(board), 0, body.into()).map_err(|e| e.to_string())?;
            }
            "teammate" => {
                self.d.team.create_teammate(board, &json!({ "name": name, "prompt": body, "does": does, "scope": "board" })).map_err(|e| e.message)?;
            }
            "skill" => {
                t.id = format!(".claude/skills/{name}/SKILL.md");
                self.project(board)?.write(&t.id, None, Some(body), note)?;
            }
            "alert" => {
                t.all = true;
                let set = &self.d.helper.runner.settings;
                // At the most it keeps, a new line would push out an older one.
                let l = set.get().feedback;
                if l.iter().any(|f| note_key(s(f, "text")) == note_key(body)) {
                    return Err("There is an alert rule that says this already.".into());
                }
                if l.len() >= crate::helper::settings::FEEDBACK_LINES_MAX {
                    return Err("There is no room for another alert rule.".into());
                }
                t.id = s(&set.add_feedback(Some(&body.into()), "suggested")?, "id").to_string();
                self.d.core.bus.emit_json(json!({ "type": "helper.updated" }));
            }
            k => return Err(format!("A new {k} can't be made here.")),
        }
        Ok(t)
    }

    /// Takes away something `make` made, while it still holds `body`. A teammate is only hidden: it may have worked since.
    pub(crate) fn unmake(&self, t: &Thing, body: &str, note: &str) -> Result<(), String> {
        if self.text_of(t)?.as_deref() != Some(body) {
            return Err(CHANGED.into());
        }
        match t.kind.as_str() {
            "snippet" => snippets::remove_snippet(&self.d.core.root, &t.id, &self.d.core.bus).map_err(|(_, e)| e),
            "teammate" if self.d.team.personal_enabled() => self.switch(t, false),
            "teammate" => self.d.team.delete_preset(&t.board, &t.id, Some("board")).map(|_| ()).map_err(|e| e.message),
            "skill" => self.project(&t.board)?.write(&t.id, Some(body), None, note),
            "alert" => {
                if !self.d.helper.runner.settings.remove_feedback(&t.id) {
                    return Err("That alert rule is gone.".into());
                }
                self.d.core.bus.emit_json(json!({ "type": "helper.updated" }));
                Ok(())
            }
            k => Err(format!("{k} can't be taken away")),
        }
    }
}

fn read_file(p: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(p) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
