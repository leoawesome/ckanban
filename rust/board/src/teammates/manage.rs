//! Team actions only. The caller supplies fields, never an HTTP method or path.
use super::{Refused, Teammates, refused};
use crate::team::{layers::Level, memory};
use serde_json::Value;
use std::sync::Arc;

impl Teammates {
    pub(super) fn manage(self: &Arc<Self>, slug: &str, b: &Value) -> Result<Value, Refused> {
        let text = |k: &str| b.get(k).and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or_else(|| refused(400, format!("{k} is required")));
        let name = || text("name").map(|s| s.trim().trim_start_matches('@'));
        let scope = b.get("scope").map(|v| Level::of(Some(v)).ok_or_else(|| refused(400, "scope must be board or global"))).transpose()?;
        let level = scope.map(|s| s.name());
        // An omitted scope never authorizes a change to all boards.
        let level = level.or(Some("board"));
        let dir = self.team.data_dir();
        match text("action")? {
            "list" => self.list(slug),
            "settings" => self.team.own_teammates(slug).into_iter().find(|t| t["name"] == name().unwrap_or_default())
                .map(Value::Object).ok_or_else(|| refused(404, "No saved teammate with this handle.")),
            "avatar" => {
                use crate::tickets::files;
                let who = name()?;
                if who == "you" || !self.team.own_teammates(slug).iter().any(|r| r["name"] == who) {
                    return Err(refused(404, "Choose a saved teammate."));
                }
                let _guard = files::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
                let map = files::list_avatars(&self.core.root);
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
                    if !matches!(k.as_str(), "label" | "does" | "prompt" | "provider" | "providerPicked" | "model" | "effort" | "account" | "lead" | "mode" | "workspace" | "canEdit" | "gallery") {
                        return Err(refused(400, format!("Unknown setting {k}")));
                    }
                }
                fields.insert("name".into(), name()?.into());
                if let Some(s) = level { fields.insert("scope".into(), s.into()); }
                Ok(Value::Object(self.team.edit_teammate(slug, &Value::Object(fields))?))
            }
            "rename" => Ok(self.team.rename_preset(slug, name()?, b.get("newName"), level)?),
            "default" => {
                self.team.set_default(slug, name()?, scope.unwrap_or(Level::Board))?;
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
                self.delete(slug, name()?, &deletion)
            }
            "undo_delete" => self.undo_delete(slug, b),
            "memory" if b.get("name").is_none() => Ok(memory::view(dir, slug)),
            "memory" => Ok(memory::view_of(dir, slug, name()?)?),
            "remember" => Ok(memory::add(dir, slug, name()?, &b["line"])?),
            "edit_memory" => Ok(memory::edit(dir, slug, name()?, text("id")?, &b["line"])?),
            "forget" => Ok(memory::forget(dir, slug, name()?, text("id")?)?),
            _ => Err(refused(400, "Unknown teammate action.")),
        }
    }
}
