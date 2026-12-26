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
}

fn conflict(e: io::Error) -> Fail {
    Fail::new(409, e.to_string())
}
impl Store {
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
        w.origins = i.bots.iter().filter_map(|bot| Some((bot.origin.clone()?, bot.id.clone()))).collect();
        w.starts_off = i.bots.iter().filter(|bot| bot.starts_off).map(|bot| bot.id.clone()).collect();
        w.brought = i
            .bots
            .iter()
            .filter_map(|bot| Some((bot.from.as_ref()?, &bot.id)))
            .filter(|(f, _)| f.board.is_none() || f.board.as_deref() == slug)
            .map(|(f, id)| ((f.board.is_some(), f.name.clone()), id.clone()))
            .collect();
        w.archive = std::mem::take(&mut w.rows);
        w.replace_jobs(global.as_ref(), board.as_ref());
        w.core_revision = i.revision;
        w.core_agent = Self::default_id(&i, None, &g, &Scope::default());
        let explicit = slug
            .and_then(|s| i.routing.boards.get(s))
            .map_or_else(|| b.settings.contains_key(if g.settings.contains_key("coreAgent") { "coreOverride" } else { "defaultTeammate" }), Option::is_some);
        let hidden = i.routing.hidden.clone();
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
            if hidden.contains(&bot.id) { w.archive.push(row) } else { w.rows.push(row) }
        }
        Ok(w)
    }
}

impl Team {
    fn registry(&self) -> Store {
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
            o.keys().any(|k| !matches!(k.as_str(), "scope" | "name" | "handle" | "label" | "does" | "provider" | "model" | "effort" | "revision" | "instructions"))
        }) {
            return Err(Fail::new(400, "Use teammate profile fields only. Write its instructions with action write_instructions."));
        }
        // Only a new one takes them here: a change of what is there names the revision it read.
        let instructions = match b.get("instructions") {
            None | Some(Value::Null) => None,
            Some(_) if id.is_some() => return Err(Fail::new(400, "Instructions are changed on their own, not with the profile.")),
            Some(v) => Some(v.as_str().ok_or_else(|| Fail::new(400, "instructions must be text"))?.trim()).filter(|t| !t.is_empty()),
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
        let key = s.put_profile(revision, id, p, &self.ais(), None, instructions, by).map_err(conflict)?;
        self.kept_who.lock().clear();
        self.who(slug).get(&key).cloned().ok_or_else(|| Fail::new(409, "Reload Team"))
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
