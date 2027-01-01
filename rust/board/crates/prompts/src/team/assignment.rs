//! Board-facing projection of the registry. Only rows are selectable.
//! Archived names are reserved for existing assignments, never new picks.
use super::*;
use crate::team::{Fail, Team};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Routing {
    pub(super) hidden: BTreeSet<String>,
    pub(super) core: Option<String>,
    pub(super) boards: BTreeMap<String, Option<String>>,
    /// Teammate's id -> the board its Chat page chat works on. Nobody in here: the chats' own board, as always.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) homes: BTreeMap<String, String>,
}

fn conflict(e: io::Error) -> Fail {
    Fail::new(409, e.to_string())
}
impl Store {
    /// Every teammate's home board, by the teammate's id. A board in here may be gone by now: the caller looks.
    pub fn homes(&self) -> io::Result<BTreeMap<String, String>> {
        Ok(self.current()?.routing.homes)
    }
    /// Sets or takes away (None) a teammate's home board. The caller has checked that the board exists.
    pub fn set_home(&self, revision: u64, id: &str, board: Option<&str>) -> io::Result<()> {
        self.change(revision, |i| {
            if !i.enabled || !i.bots.iter().any(|b| b.id == id) {
                return Err(bad("Unknown teammate ID"));
            }
            match board {
                Some(b) => i.routing.homes.insert(id.into(), key(b)?.into()),
                None => i.routing.homes.remove(id),
            };
            Ok(())
        })
    }
    /// A deleted board is nobody's home any more, so a new board of the same name doesn't become it. True: it was one.
    pub fn leave_home(&self, board: &str) -> io::Result<bool> {
        for tries in (0..5).rev() {
            let i = self.current()?;
            if !i.routing.homes.values().any(|b| b == board) {
                return Ok(false);
            }
            match self.change(i.revision, |i| {
                i.routing.homes.retain(|_, b| b != board);
                Ok(())
            }) {
                Ok(()) => return Ok(true),
                Err(e) if tries == 0 => return Err(e),
                // Somebody else saved in between.
                Err(_) => {}
            }
        }
        Ok(false)
    }
    fn routing(&self, slug: Option<&str>) -> io::Result<Who> {
        let i = self.current()?;
        let g = self.scope(None)?;
        let b = match slug {
            Some(_) => self.scope(slug)?,
            None => Scope::default(),
        };
        let root = self.0.parent().unwrap();
        // Read jobs from current settings, preserving both old handles and ID assignments.
        let global = super::super::who::read_global(root);
        let board = slug.and_then(|s| read::<Obj>(&root.join("profiles").join(s).join("profile.json")).ok());
        let mut w = Who::new(layers::merge_layers(&[], &g.rows, &b.rows), Some(&g.settings), Some(&b.settings));
        w.personal = true;
        // A deleted one's old names still lead to it, never to somebody else.
        let ever = || i.bots.iter().chain(i.gone.iter().map(|g| &g.bot));
        w.origins = ever().filter_map(|bot| Some((bot.origin.clone()?, bot.id.clone()))).collect();
        w.starts_off = i.bots.iter().filter(|bot| bot.starts_off).map(|bot| bot.id.clone()).collect();
        w.brought = ever()
            .filter_map(|bot| Some((bot.from.as_ref()?, &bot.id)))
            .filter(|(f, _)| f.board.is_none() || f.board.as_deref() == slug)
            .map(|(f, id)| ((f.board.is_some(), f.name.clone()), id.clone()))
            .collect();
        w.gone = i
            .gone
            .iter()
            .map(|g| {
                let p = &g.bot.profile;
                let row = json!({"name":g.bot.id,"botId":g.bot.id,"origin":g.bot.origin,"handle":p.name,"label":p.label,"provider":p.agent.provider,"deletedAt":g.at});
                row.as_object().unwrap().clone()
            })
            .collect();
        w.archive = std::mem::take(&mut w.rows);
        w.replace_jobs(global.as_ref(), board.as_ref());
        w.core_revision = i.revision;
        w.core_agent = Self::default_id(&i, None, &g, &Scope::default());
        let explicit = slug
            .and_then(|s| i.routing.boards.get(s))
            .map_or_else(|| b.settings.contains_key(if g.settings.contains_key("coreAgent") { "coreOverride" } else { "defaultTeammate" }), Option::is_some);
        let hidden = i.routing.hidden.clone();
        let homes = i.routing.homes.clone();
        let list = Self::project(i, slug, &g, &b, true);
        w.board_override = list.default.filter(|d| Some(d) != w.core_agent.as_ref() || explicit);
        if explicit && w.board_override.is_none() {
            w.unresolved_default = true
        }
        for bot in list.bots {
            let p = bot.profile;
            let mut row = serde_json::to_value(p.agent)?.as_object().unwrap().clone();
            row.extend(
                json!({"name":bot.id,"botId":bot.id,"origin":bot.origin,"handle":p.name,"label":p.label,"does":p.does,"source":"global","providerPicked":true})
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            if let Some(home) = homes.get(&bot.id) {
                row.insert("homeBoard".into(), json!(home));
            }
            if hidden.contains(&bot.id) { w.archive.push(row) } else { w.rows.push(row) }
        }
        Ok(w)
    }
}

impl Team {
    pub(super) fn registry(&self) -> Store {
        Store::new(&self.dir.root)
    }
    pub fn personal_enabled(&self) -> bool {
        let s = self.registry();
        (self.require_registry || s.0.exists()) && !matches!(s.status(), Ok((_, false)))
    }
    pub(crate) fn personal_who(&self, slug: Option<&str>) -> Option<Who> {
        if !self.personal_enabled() {
            return None;
        }
        Some(self.registry().routing(slug).unwrap_or_else(|e| {
            let mut w: Who = Default::default();
            w.personal = true;
            w.bot_error = Some(e.to_string());
            w
        }))
    }

    pub fn save_bot(&self, slug: &str, id: Option<&str>, b: &Value, first: bool, by: Option<&str>) -> Result<Obj, Fail> {
        if !first && b.get("scope").is_some_and(|v| v != "global") {
            return Err(Fail::new(400, "Teammates use global scope"));
        }
        if b.as_object().is_none_or(|o| {
            o.keys().any(|k| !matches!(k.as_str(), "scope" | "name" | "handle" | "label" | "does" | "provider" | "model" | "effort" | "revision" | "instructions" | "homeBoard"))
        }) {
            return Err(Fail::new(400, "Use teammate profile fields only. Write its instructions with action write_instructions."));
        }
        // Only a new one takes them here: a change of what is there names the revision it read.
        let instructions = match b.get("instructions") {
            None | Some(Value::Null) => None,
            Some(_) if id.is_some() => return Err(Fail::new(400, "Instructions are changed on their own, not with the profile.")),
            Some(v) => Some(v.as_str().ok_or_else(|| Fail::new(400, "instructions must be text"))?.trim()).filter(|t| !t.is_empty()),
        };
        // None: not said. Some(None): no home board.
        let home = match b.get("homeBoard") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(v) => Some(Some(self.home_board(v)?)),
        };
        let _guard = self.naming_closed();
        let s = self.registry();
        let roster = s.list(None).map_err(conflict)?;
        if first && (roster.revision != 1 || !roster.bots.is_empty()) {
            return Err(Fail::new(409, "Already set up"));
        }
        let existing = id.map(|n| roster.select(n).map_err(|_| Fail::new(404, "Unknown teammate ID"))).transpose()?;
        let mut p = if let Some(bot) = existing {
            bot.profile.clone()
        } else {
            let handle = presets::input_name(Some(b));
            Profile {
                name: handle.clone(),
                label: handle,
                does: String::new(),
                agent: Agent { provider: String::new(), model: None, effort: None },
            }
        };
        if let Some(n) = b.get("handle").and_then(Value::as_str) {
            p.name = n.into()
        }
        if let Some(n) = b.get("label").and_then(Value::as_str) {
            p.label = n.into()
        }
        if let Some(n) = b.get("does").and_then(Value::as_str) {
            p.does = n.into()
        }
        if let Some(a) = b.get("provider").and_then(Value::as_str) {
            if a != p.agent.provider {
                p.agent = Agent { provider: a.into(), model: None, effort: None }
            }
        }
        for (k, v) in [("model", &mut p.agent.model), ("effort", &mut p.agent.effort)] {
            if let Some(val) = b.get(k) {
                *v = serde_json::from_value(val.clone()).map_err(|_| Fail::new(400, "Expected text or null"))?
            }
        }
        // Only bot home save can check the owner's preview against current connections.
        if existing.is_some_and(|bot| p.agent != bot.profile.agent) {
            return Err(Fail::new(409, "Open the teammate profile to preview and confirm the Agent change"));
        }
        let revision = match b.get("revision") {
            None => roster.revision,
            Some(v) => v.as_u64().ok_or_else(|| Fail::new(400, "Invalid revision"))?,
        };
        let (key, _) = s.put_profile_at(revision, id, p, &self.ais(), None, instructions, by, home, None).map_err(conflict)?;
        self.kept_who.lock().clear();
        self.who(slug).get(&key).cloned().ok_or_else(|| Fail::new(409, "Reload Team"))
    }
    /// The board a home names: its slug, else its name when only one board has it. One of the user's, never a teammate's own.
    fn home_board(&self, v: &Value) -> Result<String, Fail> {
        let said = v.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| Fail::new(400, "homeBoard must be a board's slug, or null for no home board"))?;
        let boards = self.dir.user_boards().map_err(conflict)?;
        if let Some(slug) = boards.iter().filter_map(|p| p.slug()).find(|s| *s == said) {
            return Ok(slug.into());
        }
        let mut named = boards.iter().filter(|p| p.record.str("name").is_some_and(|n| n.trim().to_lowercase() == said.to_lowercase())).filter_map(|p| p.slug());
        match (named.next(), named.next()) {
            (Some(slug), None) => Ok(slug.into()),
            _ => Err(Fail::new(404, format!("There is no one board \"{said}\". Name it by its slug (list_profiles)."))),
        }
    }
    /// A teammate's home board for its Chat page chat; None: the chats' own board. Nothing else of the teammate changes.
    pub fn set_home(&self, id: &str, home: &Value) -> Result<Option<String>, Fail> {
        let home = if home.is_null() { None } else { Some(self.home_board(home)?) };
        let _guard = self.naming_closed();
        let s = self.registry();
        let (revision, _) = s.status().map_err(conflict)?;
        s.set_home(revision, id, home.as_deref()).map_err(conflict)?;
        self.kept_who.lock().clear();
        Ok(home)
    }
    /// `Store::leave_home` for the board that was just deleted.
    pub fn leave_home(&self, board: &str) -> Result<bool, Fail> {
        if !self.personal_enabled() {
            return Ok(false);
        }
        let _guard = self.naming_closed();
        let was = self.registry().leave_home(board).map_err(conflict)?;
        self.kept_who.lock().clear();
        Ok(was)
    }
    pub fn hide_bot(&self, slug: &str, id: &str, hide: bool, revision: u64) -> Result<(), Fail> {
        let _guard = self.naming_closed();
        if !self.who(slug).personal {
            return Err(Fail::new(409, "Teammate list unavailable"));
        }
        self.registry()
            .change(revision, |i| {
                if !i.enabled || !i.bots.iter().any(|b| b.id == id) {
                    return Err(bad("Unknown teammate ID"));
                }
                if hide {
                    i.routing.hidden.insert(id.into());
                } else {
                    i.routing.hidden.remove(id);
                }
                Ok(())
            })
            .map_err(conflict)
    }
    pub(crate) fn bot_default(&self, slug: &str, scope: &str, id: &str, local: Option<&Value>, expected: Option<&Value>) -> Result<(), Fail> {
        let _guard = self.naming_closed();
        let w = self.who(slug);
        if expected.is_some_and(|v| v != &json!({"default":w.starter(),"boardOverride":w.board_override,"coreRevision":w.core_revision})) {
            return Err(Fail::new(409, "Defaults changed"));
        }
        let eligible = |n: &str| -> io::Result<String> {
            let r = w.choice(n).ok_or_else(|| bad("Choose an available teammate"))?;
            let work = self.work_of(r);
            if !work.can && work.rests_till.is_none() {
                return Err(bad("Choose a signed-in teammate"));
            }
            Ok(n.into())
        };
        self.registry()
            .change(w.core_revision, |i| {
                match scope {
                    "core" | "global" => {
                        i.routing.core = Some(eligible(id)?);
                        if let Some(v) = local {
                            i.routing.boards.insert(slug.into(), if v.is_null() { None } else { Some(eligible(v.as_str().unwrap_or(""))?) });
                        }
                    }
                    "board" => {
                        i.routing.boards.insert(slug.into(), Some(eligible(id)?));
                    }
                    "inherit" => {
                        i.routing.boards.insert(slug.into(), None);
                    }
                    _ => return Err(bad("Unknown default scope")),
                }
                Ok(())
            })
            .map_err(conflict)
    }
}
