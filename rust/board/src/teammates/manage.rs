//! Team actions only. The caller supplies fields, never an HTTP method or path.
use super::{Refused, Teammates, refused};
use crate::team::{layers::Level, memory};
use crate::tickets::files;
use serde_json::{Value, json};
use std::sync::Arc;

impl Teammates {
    fn move_avatar(&self, old: &str, new: Option<&str>) -> Result<(), String> {
        if Some(old) == new { return Ok(()); }
        if !files::list_avatars(&self.core.root).contains_key(old) { return Ok(()); }
        let shared = self.team.still_uses_handle(old);
        let _guard = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
        let map = files::list_avatars(&self.core.root);
        let Some(look) = map.get(old) else { return Ok(()) };
        if look.get("animal").is_none() && look.get("tile").is_none() { return Ok(()); }
        let mut next = if shared { map.clone() } else { files::without_avatar(&map, old) };
        if let Some(new) = new {
            if !next.get(new).is_some_and(|v| v.get("animal").is_some() || v.get("tile").is_some()) {
                next = files::with_avatar(&next, new, look).map_err(|(_, e)| e)?;
            }
        }
        if next == map { return Ok(()); }
        files::save_avatars(&self.core.root, &next).map_err(|(_, e)| e)
    }

    pub(super) fn manage(self: &Arc<Self>, slug: &str, b: &Value, agent: Option<&str>) -> Result<Value, Refused> {
        let text = |k: &str| b.get(k).and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or_else(|| refused(400, format!("{k} is required")));
        let name = || text("name").map(|s| s.trim().trim_start_matches('@'));
        let scope = b.get("scope").map(|v| Level::of(Some(v)).ok_or_else(|| refused(400, "scope must be board or global"))).transpose()?;
        let level = scope.map(|s| s.name());
        // An omitted scope never authorizes a change to all boards.
        let level = level.or(Some("board"));
        let dir = self.team.data_dir();
        let action = text("action")?;
        if self.team.personal_enabled() {
            match action {
                "settings" => return self.team.who(slug).choice(name()?).cloned().map(Value::Object).ok_or_else(|| refused(404, "Choose a saved bot")),
                "rename" | "edit" | "hide" | "restore" => {
                    if scope != Some(Level::Global) {
                        return Err(refused(400, "Bot changes require global scope"));
                    }
                    let revision = b["revision"].as_u64().ok_or_else(|| refused(400, "revision is required"))?;
                    if matches!(action, "hide" | "restore") {
                        self.team.hide_bot(slug, name()?, action == "hide", revision)?;
                    } else {
                        let mut fields = if action == "rename" { json!({"handle":text("newName")?}) } else { b["settings"].clone() };
                        if !fields.is_object() {
                            return Err(refused(400, "settings is required"));
                        }
                        fields["revision"] = revision.into();
                        self.team.save_bot(slug, Some(name()?), &fields, false)?;
                    }
                    self.core.bus.emit_json(json!({"type":"core-agent.updated"}));
                    self.look_at_alerts();
                    return self.list(slug);
                }
                "delete" | "undo_delete" | "handover" => return Err(refused(409, "Use hide or restore to keep existing work.")),
                _ => {}
            }
        }
        match action {
            "list" => self.list(slug),
            "settings" => self.team.own_teammates(slug).into_iter().find(|t| t["name"] == name().unwrap_or_default())
                .map(Value::Object).ok_or_else(|| refused(404, "No saved teammate with this handle.")),
            "avatar" => {
                let _busy = self.busy.lock();
                let who = name()?;
                if who == "you" || self.team.who(slug).choice(who).is_none() {
                    return Err(refused(404, "Choose a saved teammate."));
                }
                let _guard = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
                let map = files::list_avatars(&self.core.root);
                if b.get("animal").is_none() && b.get("tile").is_none() {
                    let next = files::without_avatar(&map, who);
                    files::save_avatars(&self.core.root, &next).map_err(|(s, e)| refused(s, e))?;
                    self.core.bus.emit_json(json!({ "type": "avatars.updated" }));
                    return Ok(serde_json::json!({"reset":true}));
                }
                let mut look = map.get(who).cloned().unwrap_or_else(|| serde_json::json!({}));
                for k in ["animal", "tile"] {
                    if let Some(v) = b.get(k) {
                        if files::clean_look(b, Some(who)).get(k) != Some(v) {
                            return Err(refused(400, format!("Unknown {k}.")));
                        }
                        look[k] = v.clone();
                    }
                }
                let next = files::with_avatar(&map, who, &look).map_err(|(s, e)| refused(s, e))?;
                files::save_avatars(&self.core.root, &next).map_err(|(s, e)| refused(s, e))?;
                self.core.bus.emit_json(json!({ "type": "avatars.updated" }));
                Ok(next[who].clone())
            }
            "gallery" => Ok(self.team.gallery(slug)?),
            "add_gallery" => Ok(self.team.add_from_gallery(slug, name()?, Some(scope.unwrap_or(Level::Board)), None)?),
            "first" => {
                self.team.make_first(slug, b)?;
                self.list(slug)
            }
            "edit" => {
                let mut fields = b["settings"].as_object().filter(|m| !m.is_empty()).cloned().ok_or_else(|| refused(400, "Give the settings to change."))?;
                for k in fields.keys() {
                    if !matches!(k.as_str(), "label" | "does" | "prompt" | "provider" | "providerPicked" | "model" | "effort" | "lead" | "mode" | "workspace" | "canEdit" | "gallery") {
                        return Err(refused(400, format!("Unknown setting {k}")));
                    }
                }
                fields.insert("name".into(), name()?.into());
                if let Some(s) = level { fields.insert("scope".into(), s.into()); }
                Ok(Value::Object(self.team.edit_teammate(slug, &Value::Object(fields))?))
            }
            "rename" => {
                let _busy = self.busy.lock();
                let old = name()?;
                let mut result = self.team.rename_preset(slug, old, b.get("newName"), level)?;
                let new = result["teammate"]["name"].as_str();
                if let Err(e) = self.move_avatar(old, new) {
                    result["avatarWarning"] = e.into();
                }
                Ok(result)
            }
            "core" if scope == Some(Level::Global) => {
                self.team.set_core(slug, name()?)?;
                self.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
                self.list(slug)
            }
            "inherit" => {
                self.team.inherit_core(slug)?;
                self.list(slug)
            }
            "default" => {
                self.team.set_default(slug, name()?, scope.unwrap_or(Level::Board))?;
                if scope == Some(Level::Global) {
                    self.core.bus.emit_json(json!({ "type": "core-agent.updated" }));
                }
                self.look_at_alerts();
                self.list(slug)
            }
            "jobs" => {
                self.put_jobs(slug, b)?;
                self.list(slug)
            }
            "now" => self.now_of(slug, name()?),
            "handover" => self.handover(slug, name()?, level),
            "delete" => {
                let mut deletion = b.clone();
                deletion["scope"] = "board".into();
                if let Some(scope) = scope { deletion["scope"] = scope.name().into(); }
                let mut result = self.delete(slug, name()?, &deletion)?;
                if let Err(e) = self.move_avatar(name()?, None) {
                    result["avatarWarning"] = e.into();
                }
                Ok(result)
            }
            "undo_delete" => self.undo_delete(slug, b),
            "memory" if b.get("name").is_none() => Ok(memory::view(dir, slug)),
            "memory" => Ok(memory::view_of(dir, slug, name()?)?),
            "remember" => {
                let mut line = b["line"].clone();
                if let Some(agent) = agent {
                    let by = crate::team::presets::preset_name(agent);
                    let fields = line.as_object_mut().ok_or_else(|| refused(400, "line is required"))?;
                    fields.insert("source".into(), serde_json::json!({"by":format!("agent-{by}")}));
                }
                Ok(memory::add(dir, slug, name()?, &line)?)
            }
            "edit_memory" => Ok(memory::edit(dir, slug, name()?, text("id")?, &b["line"])?),
            "forget" => Ok(memory::forget(dir, slug, name()?, text("id")?)?),
            _ => Err(refused(400, "Unknown teammate action.")),
        }
    }
}
